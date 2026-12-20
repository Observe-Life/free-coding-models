/**
 * @file gemini-native.js
 * @description Gemini native protocol passthrough provider (Router v2).
 *
 * @details
 *   📖 The OpenAI-compat chain already serves googleai via
 *   `/v1beta/openai/chat/completions`, but Google's native protocol
 *   (`/v1beta/*` REST + Files API resumable uploads on `/upload/*`) has no
 *   OpenAI equivalent. This module forwards those requests 1:1 to
 *   generativelanguage.googleapis.com with both request and response bodies
 *   streamed (SSE and resumable uploads pass through without full buffering).
 *
 *   Engine integration (deliberate, not a bypass):
 *   - Auth: every upstream request carries `x-goog-api-key` taken from the
 *     existing googleai key chain (apiKeys.googleai / GOOGLE_API_KEY env var).
 *   - Accounting keys are provider×model, matching the OpenAI chain:
 *     `/v1beta/models/<model>:generateContent` books under
 *     `googleai/<model>`; model-agnostic calls (Files API, model listing)
 *     book under the fixed `googleai-native/__files` key. Successes and
 *     failures go through the SAME breaker store / request history as
 *     OpenAI-compat traffic (markSuccess / applyFailureVerdict / history).
 *   - Retry semantics: `/upload/*` NEVER retries (resumable sessions are
 *     stateful — re-sending would create duplicate files), and the exact
 *     `/upload` path gets the same semantics. Other paths retry network
 *     errors, 5xx and 429/408 using the engine's existing attempt budget
 *     (failover.maxRetries); any other 4xx never retries. Bodyless methods
 *     (GET/HEAD/DELETE/OPTIONS) retry by re-sending the same request (B7).
 *     When the upstream answers a retryable status BEFORE the request body
 *     has fully flowed through the pull-based tee, the gateway aborts the
 *     dead attempt and drains the remaining body to complete the replay copy
 *     (B6); if the copy cannot be completed (cap overflow / not buffered in
 *     time), the REAL upstream status and error body are forwarded and the
 *     skip is marked `replay_unavailable` in the request history — never a
 *     synthetic "unknown error". Draining and discarding an undrainable
 *     body are each individually bounded by `bodyReadTimeoutMs` (deliberate
 *     per-phase timeout budget, S3): the worst case before the client sees
 *     the real upstream error is 2×bodyReadTimeoutMs. Residual semantics
 *     (deliberate): request bodies larger than the replay cap
 *     (FCM_GEMINI_NATIVE_REPLAY_CAP_MB,
 *     default 32MB) keep a single attempt and never retry — the loss is
 *     marked `replay_overflow: true` in the request history, never silent.
 *     When retries are exhausted, 429/408 keep their original status instead
 *     of being rewritten to 502, and the upstream `Retry-After` header
 *     backfills the quota pause window.
 *   - Client aborts (B5): a client-side disconnect — before the upstream
 *     answers or mid-stream — is nobody's fault. It is booked as
 *     `client_aborted` in the request history and NEVER produces breaker
 *     health damage, `served` outcomes or markSuccess calls.
 *   - Health integration is read-write: a catalog model in cold storage
 *     or with an active quota pause fast-fails (503) without touching upstream
 *     until the cold deadline passes (probe results are display-only).
 *     Model ids outside the sources.js googleai catalog are served 1:1 but
 *     never book cold-storage / probe state (bounded persistence).
 *   - Security: sensitive inbound headers (Authorization / Cookie / x-api-key /
 *     x-fcm-* / x-request-id) are stripped before forwarding; the gateway's
 *     own `x-goog-api-key` is authoritative upstream. A client-supplied
 *     `?key=` query param is stripped the same way.
 *   - Stream interruption: if the upstream body breaks after the response
 *     headers were forwarded, the client connection is destroyed and the
 *     request is booked as a stream-interruption failure (never `served`).
 *   - Backpressure: the request tee is pull-based (the inbound request pauses
 *     whenever the upstream consumer stops reading); `/upload/*` streams
 *     through Node's own backpressured adapter with no tee wrapper at all.
 *   - Files API: the upstream `x-goog-upload-url` response header has its
 *     host rewritten to the gateway's external origin (X-Forwarded-Proto /
 *     X-Forwarded-Host, falling back to the Host header — which is plaintext
 *     http unless a proxy explicitly declares `X-Forwarded-Proto: https`) so
 *     the subsequent PUT upload segment also traverses this gateway's
 *     `/upload/*` route.
 *   - Outbound traffic uses the global fetch only; proxying is a deployment
 *     concern (NODE_USE_ENV_PROXY=1 + HTTPS_PROXY). No proxy is configured
 *     or hardcoded in this repository.
 *
 *   📖 Test seam: FCM_GEMINI_NATIVE_UPSTREAM_ORIGIN overrides the upstream
 *   origin so integration tests can point the passthrough at a local mock.
 *
 * @exports GEMINI_NATIVE_UPSTREAM_ORIGIN — default upstream origin
 * @exports GEMINI_NATIVE_FILES_KEY — fixed accounting key for model-agnostic calls
 * @exports resolveGeminiUpstreamOrigin() — origin with env override applied
 * @exports isGeminiNativePath(pathname) — admission check for the passthrough routes
 * @exports extractGeminiAccountingKey(pathname) — provider×model accounting key
 * @exports rewriteUploadUrlHeader(url, externalOrigin) — host-swap for x-goog-upload-url
 * @exports resolveExternalOrigin(req, port) — gateway origin as the caller sees it
 * @exports probeGeminiNativeModel({ modelId, apiKey, ... }) — free-tier GET probe
 * @exports handleGeminiNativePassthrough({ req, res, url, runtime, requestId }) — streaming forwarder
 */

import { Readable } from 'node:stream'

import { getApiKey } from '../config.js'
import { classifyFailure, FAILURE_KINDS } from './failure-classifier.js'
// 📖 S2 fix: shared retryable-status set (no more drifting mirror of the
// engine's table; the daemon imports the same module).
import { RETRYABLE_STATUS_CODES } from './retry-status-codes.js'
// 📖 E2 fix: the googleai catalog (data-only module, no import cycle) gates
// which model keys are allowed to book breaker/probe state.
import { sources } from '../../../sources.js'

export const GEMINI_NATIVE_UPSTREAM_ORIGIN = 'https://generativelanguage.googleapis.com'
export const GEMINI_NATIVE_FILES_KEY = 'googleai-native/__files'
export const GEMINI_NATIVE_PROTOCOL = 'gemini-native'

// 📖 E2: the googleai catalog model ids (sources.js). Only these (plus the
// fixed files key) book breaker/probe state — a client-supplied model path
// outside the catalog must not grow the persisted ledgers without bound.
const GOOGLEAI_CATALOG_MODELS = new Set(
  (sources.googleai?.models || [])
    .filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string')
    .map((entry) => entry[0]),
)

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  // 📖 B2 fix: sensitive / internal inbound headers must never reach the
  // upstream provider (same strip surface as cloneHeadersForUpstream in
  // router-daemon.js — the local router token can arrive as Authorization or
  // x-api-key, and browser cookies belong to the local session only).
  'authorization',
  'cookie',
  'x-api-key',
  'x-request-id',
  // 📖 Replaced (auth) or rewritten per-hop:
  'x-goog-api-key',
  'x-forwarded-host',
  'x-forwarded-proto',
  // 📖 undici computes/validates content-length itself for Buffer bodies and
  // uses chunked encoding for streamed ones; forwarding the client's value
  // alongside a stream body can trip undici's length validation.
  'content-length',
])

// 📖 B2 fix: whole header *families* stripped by prefix (x-fcm-* internals).
const STRIPPED_HEADER_PREFIXES = ['x-fcm-']

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  // 📖 undici auto-decompresses gzip/br responses, so these describe the
  // decoded body we forward and must not leak to the client.
  'content-encoding',
  'content-length',
])

// 📖 B4 fix: retry replay buffer cap — request bodies larger than this keep
// a single attempt and never retry (only the replay copy is dropped; the
// stream itself still forwards). Configurable via
// FCM_GEMINI_NATIVE_REPLAY_CAP_MB (default 32) and VISIBLY marked in the
// request history (`replay_overflow: true`) instead of silently degrading.
// /upload/* never tees at all (no retries there).
const DEFAULT_REPLAY_CAP_BYTES = 32 * 1024 * 1024

function replayCapBytes() {
  const raw = Number.parseInt(process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw * 1024 * 1024 : DEFAULT_REPLAY_CAP_BYTES
}

export function resolveGeminiUpstreamOrigin() {
  const override = (process.env.FCM_GEMINI_NATIVE_UPSTREAM_ORIGIN || '').trim().replace(/\/+$/, '')
  return override || GEMINI_NATIVE_UPSTREAM_ORIGIN
}

export function isGeminiNativePath(pathname) {
  if (typeof pathname !== 'string') return false
  return pathname === '/v1beta'
    || pathname === '/upload'
    || pathname.startsWith('/v1beta/')
    || pathname.startsWith('/upload/')
}

/**
 * 📖 Accounting key for a passthrough path: provider×model when the path
 * names a model, the fixed files key otherwise (Files API, model listing).
 */
export function extractGeminiAccountingKey(pathname) {
  const match = /\/models\/([^/:]+)/.exec(pathname || '')
  if (match) {
    let model = match[1]
    try { model = decodeURIComponent(model) } catch { /* keep raw */ }
    if (model) return `googleai/${model}`
  }
  return GEMINI_NATIVE_FILES_KEY
}

export function rewriteUploadUrlHeader(uploadUrl, externalOrigin) {
  if (typeof uploadUrl !== 'string' || !uploadUrl) return uploadUrl
  if (!externalOrigin) return uploadUrl
  try {
    const parsed = new URL(uploadUrl)
    const external = new URL(externalOrigin)
    parsed.protocol = external.protocol
    parsed.host = external.host
    return parsed.toString()
  } catch {
    return uploadUrl
  }
}

/**
 * 📖 Gateway origin as the calling client sees it. Deployment note: caddy's
 * reverse_proxy sets X-Forwarded-Proto / X-Forwarded-Host by default, and an
 * explicit `X-Forwarded-Proto: https` is the ONLY signal that the external
 * hop is TLS. Without those headers the caller is hitting this process
 * directly — and this process serves plaintext HTTP — so the origin is http
 * (the B1 fix: never default a foreign host to https).
 */
export function resolveExternalOrigin(req, port) {
  const proto = (req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim()
  const host = (req.headers['x-forwarded-host'] || '').toString().split(',')[0].trim()
    || (req.headers.host || '').toString().trim()
  if (host) {
    const scheme = proto === 'https' ? 'https' : 'http'
    try { return new URL(`${scheme}://${host}`).origin } catch { /* fall through */ }
  }
  return `http://127.0.0.1:${port}`
}

/**
 * 📖 Free-tier native probe: GET /v1beta/models/<model> with the key header.
 * Consumes no generation quota; returns { ok, code, latencyMs, detail }.
 */
export async function probeGeminiNativeModel({ modelId, apiKey, upstreamOrigin = resolveGeminiUpstreamOrigin(), timeoutMs = 10000 }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    const response = await fetch(`${upstreamOrigin}/v1beta/models/${encodeURIComponent(modelId)}`, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal,
    })
    try { await response.arrayBuffer() } catch { /* drain best-effort */ }
    return { ok: response.ok, code: response.status, latencyMs: Date.now() - started }
  } catch (error) {
    return {
      ok: false,
      code: null,
      latencyMs: Date.now() - started,
      detail: error?.name === 'AbortError' ? 'probe timeout' : (error?.message || String(error)),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 📖 Tee the inbound request body: stream it to the upstream while keeping a
 * bounded replay copy so a retryable failure can re-send it. Bodies past the
 * cap stream fine but lose replay (replay() returns null).
 *
 * 📖 B4 fix — backpressure: the inbound request only flows while the upstream
 * consumer actually pulls. Every chunk pauses `req` again right after being
 * enqueued; `pull()` resumes it. So at most one chunk sits outside the
 * consumer's own buffering and a slow upstream can no longer balloon the
 * gateway's memory with an arbitrary large body.
 *
 * 📖 Test seam: exported so the backpressure/overflow contract can be unit
 * tested against a fake request.
 */
export function teeRequestBody(req, capBytes) {
  const chunks = []
  let total = 0
  let overflow = false
  let ended = false
  let failure = null
  // 📖 B6: drain state — an explicit drain() resumes the inbound flow so the
  // replay copy can be completed AFTER an early upstream response (the
  // pull-based tee alone would leave the body half-buffered forever).
  let draining = false
  let drainWaiter = null
  const settleDrain = (result) => {
    const waiter = drainWaiter
    drainWaiter = null
    if (waiter) waiter(result)
  }
  // 📖 The controller is captured in start()/pull() so the request-event
  // handlers (registered outside the ReadableStream constructor) can reach it.
  let controllerRef = null

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller
      if (ended) { try { controller.close() } catch { /* already closed */ } }
    },
    pull(controller) {
      controllerRef = controller
      // 📖 The consumer wants bytes → let the inbound request flow again.
      if (ended) { try { controller.close() } catch { /* already closed */ } return }
      if (failure) { try { controller.error(failure) } catch { /* already closed */ } return }
      req.resume()
    },
    cancel() {
      // 📖 B6: the consumer went away — e.g. the attempt was aborted after an
      // early upstream response, so the dead upstream stops consuming the
      // request body. Do NOT destroy the inbound request here: its remaining
      // bytes must stay drainable to complete the replay copy for the retry.
      // The tee keeps buffering under the same cap; stray enqueues below are
      // caught.
    },
  })

  req.on('data', (chunk) => {
    // 📖 Hold the inbound flow until the next pull (B4 backpressure) — unless
    // an explicit drain is running (B6), which must reach the body's end.
    if (!draining) req.pause()
    if (capBytes > 0 && !overflow) {
      total += chunk.length
      if (total > capBytes) {
        overflow = true
        chunks.length = 0
        settleDrain(null)
      } else {
        chunks.push(chunk)
      }
    }
    const controller = controllerRef
    if (!controller) return
    try { controller.enqueue(chunk) } catch { /* downstream already closed */ }
  })
  req.on('end', () => {
    ended = true
    settleDrain(overflow ? null : Buffer.concat(chunks))
    const controller = controllerRef
    if (!controller) return
    try { controller.close() } catch { /* already closed */ }
  })
  req.on('error', (error) => {
    failure = error
    settleDrain(null)
    const controller = controllerRef
    if (!controller) return
    try { controller.error(error) } catch { /* already closed */ }
  })
  // 📖 Attaching a 'data' handler flips the request into flowing mode; pause
  // immediately so bytes only move when pull() resumes the stream.
  req.pause()

  return {
    stream,
    // 📖 A replay is only valid when the full body arrived within the cap.
    replay: () => (ended && !overflow ? Buffer.concat(chunks) : null),
    // 📖 B4: observable overflow so the lost retry capability can be marked
    // in the request history instead of failing silently.
    overflowed: () => overflow,
    // 📖 B6: complete the replay copy on demand — resume the inbound flow and
    // wait for the body's end (or overflow/request failure). Resolves with
    // the replayable buffer, or null when the body cannot be fully buffered.
    drain: () => new Promise((resolve) => {
      if (ended) return resolve(overflow ? null : Buffer.concat(chunks))
      if (overflow || failure) return resolve(null)
      drainWaiter = resolve
      draining = true
      req.resume()
    }),
    // 📖 B6: discard the rest of the inbound body (the caller bounds it).
    // Responding while the request still has unread bytes makes Node tear
    // down the socket (RST) — which discards the error response in flight —
    // so a real-error passthrough must drain the remainder first.
    discardRest: () => new Promise((resolve) => {
      if (ended) return resolve()
      const done = () => resolve()
      req.once('end', done)
      req.once('error', done)
      req.once('close', done)
      draining = true
      req.resume()
    }),
  }
}

function buildUpstreamHeaders(req, apiKey) {
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue
    if (STRIPPED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue
    headers[name] = value
  }
  headers['x-goog-api-key'] = apiKey
  return headers
}

/**
 * 📖 Strip a client-supplied ?key= query param: the gateway authenticates with
 * its own googleai key; client keys must not leak to upstream (the injected
 * x-goog-api-key header is authoritative).
 */
function sanitizedSearch(url) {
  if (!url.searchParams.has('key')) return url.search
  const params = new URLSearchParams(url.searchParams)
  params.delete('key')
  const text = params.toString()
  return text ? `?${text}` : ''
}

function sendGeminiError(res, statusCode, message, requestId) {
  if (res.writableEnded) return
  // 📖 E4: keep Google-style status semantics when the original status is
  // forwarded (429 exhausted stays RESOURCE_EXHAUSTED, 408 stays UNAVAILABLE).
  const statusText = statusCode >= 500 || statusCode === 408
    ? 'UNAVAILABLE'
    : statusCode === 429 ? 'RESOURCE_EXHAUSTED' : 'INVALID_ARGUMENT'
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({
    error: { code: statusCode, message, status: statusText },
    ...(requestId ? { request_id: requestId } : {}),
  }))
}

/**
 * 📖 S1 fix: parse the upstream Retry-After header (seconds or HTTP-date)
 * into a millisecond window for the quota pause bookkeeping.
 */
function parseRetryAfterMs(value) {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const when = Date.parse(value)
  return Number.isNaN(when) ? null : Math.max(0, when - Date.now())
}

function appendHistoryEntry(runtime, { requestId, key, outcome, attempts, wallMs, stream, replayOverflow = false, replayUnavailable = null }) {
  try {
    runtime.history.append({
      request_id: requestId,
      at: new Date().toISOString(),
      set: null,
      protocol: GEMINI_NATIVE_PROTOCOL,
      model_requested: key,
      served_model: outcome === 'served' ? key : null,
      outcome,
      attempts,
      skipped: [],
      wall_ms: wallMs,
      tokens: null,
      stream,
      // 📖 B4: `true` when the body exceeded the replay cap, so the silently
      // lost retry capability is visible in the ledger.
      replay_overflow: replayOverflow === true,
      // 📖 B6: why a budgeted retry was skipped (`replay_overflow` — the body
      // is past the cap; `body_not_buffered` — the upstream answered before
      // the body could be buffered). Absent when no retry was skipped.
      ...(replayUnavailable ? { replay_unavailable: replayUnavailable } : {}),
      last_resort_used: false,
    })
  } catch (error) {
    runtime.logger?.warn?.('gemini-native: history append failed', { error: error?.message })
  }
}

/**
 * 📖 Streaming forwarder: /v1beta/* and /upload/* → upstream, same path and
 * query (minus the client `key` param), request and response bodies streamed.
 * Never throws; every outcome is booked into the breaker/history ledgers.
 */
export async function handleGeminiNativePassthrough({ req, res, url, runtime, requestId }) {
  const apiKey = getApiKey(runtime.config, 'googleai')
  if (!apiKey) {
    sendGeminiError(
      res,
      503,
      'Gemini native passthrough is unavailable: no googleai API key configured. '
        + 'Set apiKeys.googleai in the config (or the GOOGLE_API_KEY environment variable).',
      requestId,
    )
    return
  }

  const key = extractGeminiAccountingKey(url.pathname)
  // 📖 E2: only catalog models (plus the fixed files key) book cold-storage/probe
  // state; anything else is served 1:1 without touching the health ledgers,
  // so client-made model paths cannot grow the persisted stores unbounded.
  const isCatalogKey = key === GEMINI_NATIVE_FILES_KEY
    || GOOGLEAI_CATALOG_MODELS.has(key.slice('googleai/'.length))
  // 📖 E1: the passthrough READS the same health ledgers the engine routes
  // by. A seat in cold storage or an active quota pause fast-fails without
  // touching the upstream; cold storage ends only when its deadline passes.
  // (Non-catalog keys never get a cold-storage entry, so they pass.)
  const coldEntry = runtime.evaluateCold(key)
  const coldState = coldEntry?.state || 'NORMAL'
  if (coldState === 'COLD' || runtime.quotaPauseActive(key)) {
    const until = Number.isFinite(coldEntry?.coldUntil) ? new Date(coldEntry.coldUntil).toISOString() : null
    const reason = coldState === 'COLD'
      ? `cold storage active for ${key}${until ? ` until ${until}` : ''}`
      : `quota pause active for ${key}`
    sendGeminiError(res, 503, `Gemini native passthrough fast-fail: ${reason}.`, requestId)
    appendHistoryEntry(runtime, { requestId, key, outcome: 'failed', attempts: [], wallMs: 0, stream: url.pathname.includes(':streamGenerateContent') })
    return
  }
  const isUpload = url.pathname === '/upload' || url.pathname.startsWith('/upload/')
  const isStreamPath = url.pathname.includes(':streamGenerateContent')
  const upstreamOrigin = resolveGeminiUpstreamOrigin()
  const target = `${upstreamOrigin}${url.pathname}${sanitizedSearch(url)}`
  const headers = buildUpstreamHeaders(req, apiKey)
  const externalOrigin = resolveExternalOrigin(req, runtime.port)

  const hasRequestBody = !['GET', 'HEAD', 'DELETE', 'OPTIONS'].includes(req.method)
  let tee = null
  let replayBody = null
  if (hasRequestBody) {
    if (isUpload) {
      // 📖 B4: /upload/* never retries, so there is NO tee wrapper at all —
      // the raw request streams through Node's own backpressured adapter.
      tee = null
    } else {
      tee = teeRequestBody(req, replayCapBytes())
    }
  }

  const maxAttempts = isUpload
    ? 1
    : Math.min(1 + (runtime.routerConfig().failover.maxRetries ?? 0), 6)
  const bodyReadTimeoutMs = runtime.failoverSettings().bodyReadTimeoutMs

  let clientGone = false
  const startedAt = performance.now()
  const attempts = []
  let activeController = new AbortController()
  const onClientClose = () => {
    clientGone = true
    try { activeController.abort(new Error('client disconnected')) } catch { /* noop */ }
  }
  res.on('close', onClientClose)

  const armHeaderTimeout = () => {
    const controller = new AbortController()
    activeController = controller
    if (clientGone) controller.abort(new Error('client disconnected'))
    const timer = setTimeout(() => controller.abort(new Error('upstream headers timeout')), bodyReadTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    return timer
  }

  let lastStatus = null
  let lastDetail = 'unknown error'
  let lastRetryAfterMs = null
  let uploadBodyStream = null
  // 📖 B6: set when a budgeted retry was skipped because the replay copy was
  // unavailable (`replay_overflow` / `body_not_buffered`); lands in history.
  let replayUnavailable = null

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const timer = armHeaderTimeout()
      let response = null
      try {
        let body = undefined
        if (hasRequestBody) {
          if (attempt === 1) {
            // 📖 B4: uploads stream through Node's backpressured adapter with
            // no replay copy; other paths use the pull-based tee.
            body = isUpload
              ? (uploadBodyStream ||= Readable.toWeb(req))
              : tee.stream
          } else {
            body = replayBody
          }
        }
        // 📖 B7: a bodyless method (GET/HEAD/DELETE/OPTIONS) legitimately has
        // no body on any attempt — only a replayable-body request may break
        // here when the body for attempt > 1 is missing.
        if (attempt > 1 && hasRequestBody && !body) break
        response = await fetch(target, {
          method: req.method,
          headers,
          body,
          ...(hasRequestBody ? { duplex: 'half' } : {}),
          redirect: 'manual',
          signal: activeController.signal,
        })
      } catch (error) {
        clearTimeout(timer)
        lastStatus = null
        lastDetail = error?.name === 'AbortError'
          ? (clientGone ? 'client disconnected' : 'upstream headers timeout')
          : (error?.message || String(error))
        attempts.push({ model: key, status: null, latency_ms: Math.round(performance.now() - startedAt), error: lastDetail, at: new Date().toISOString() })
        // 📖 B7: a bodyless request has nothing to replay — it retries by
        // simply re-sending the same request, so it must not be broken out of
        // just because `replayBody` is (and stays) null.
        if (!clientGone && !replayBody && tee && !tee.overflowed()) replayBody = tee.replay()
        if (clientGone || attempt >= maxAttempts) break
        if (hasRequestBody && !replayBody) break
        continue
      }
      clearTimeout(timer)

      lastStatus = response.status
      const latencyMs = Math.round(performance.now() - startedAt)
      // 📖 S1: honor the upstream's Retry-After window when it rate-limits.
      const retryAfterMs = response.status === 429
        ? parseRetryAfterMs(response.headers.get('retry-after'))
        : null
      if (retryAfterMs != null) lastRetryAfterMs = retryAfterMs

      const retryable = !response.ok && RETRYABLE_STATUS_CODES.has(response.status)
      if (retryable && attempt < maxAttempts) {
        // 📖 B6: capture the upstream response body up front — after the abort
        // below (early-answer handling) it can no longer be consumed, and the
        // skip path must forward the REAL upstream error body, not a stub.
        // 📖 S1: the header timer was already cleared, so this read would
        // otherwise be bounded only by undici's 300s default bodyTimeout.
        // Race it against `bodyReadTimeoutMs`; on timeout abort this attempt —
        // the body resolves EMPTY and the existing skip/passthrough path
        // below proceeds (clientGone is re-checked right after).
        let bodyReadTimer = null
        const errorBodyBuffer = await Promise.race([
          response.arrayBuffer().catch(() => new Uint8Array()),
          new Promise((resolve) => {
            bodyReadTimer = setTimeout(() => {
              try { activeController.abort(new Error('upstream error body read timeout')) } catch { /* noop */ }
              resolve(new Uint8Array())
            }, bodyReadTimeoutMs)
            if (typeof bodyReadTimer.unref === 'function') bodyReadTimer.unref()
          }),
        ])
        clearTimeout(bodyReadTimer)
        const earlyErrorBody = Buffer.from(errorBodyBuffer)
        // 📖 S2: the client may have left while this error body was being
        // read (or before it even arrived). A departed client is neither
        // drained, responded to, nor judged against breaker health (B5
        // semantics): book `client_aborted` and stop — never `failed` +
        // applyFailureVerdict for someone who is no longer there.
        if (clientGone) {
          appendHistoryEntry(runtime, {
            requestId,
            key,
            outcome: 'client_aborted',
            attempts,
            wallMs: Math.round(performance.now() - startedAt),
            stream: isStreamPath,
            replayOverflow: tee ? tee.overflowed() : false,
          })
          return
        }
        // 📖 B7: a bodyless request retries by re-sending the same request.
        let canRetry = !hasRequestBody || replayBody != null
        if (!canRetry && tee) {
          // 📖 B6: the upstream can answer (an edge 429/5xx) BEFORE the inbound
          // body has fully flowed through the pull-based tee. Complete the
          // replay copy by draining the rest of the body — abort this upstream
          // attempt first so it stops consuming the request body.
          replayBody = tee.overflowed() ? null : tee.replay()
          if (!replayBody && !tee.overflowed()) {
            try { activeController.abort(new Error('upstream answered early; stop consuming the request body')) } catch { /* noop */ }
            // 📖 S3 (口径): this timer bounds the DRAIN PHASE only. The skip
            // path's discardRest below runs its OWN bodyReadTimeoutMs timer,
            // so the worst case for an undrainable body is
            // 2×bodyReadTimeoutMs before the client sees the real upstream
            // error. Deliberate: each phase is individually bounded.
            replayBody = await Promise.race([
              tee.drain(),
              new Promise((resolve) => {
                const drainTimer = setTimeout(() => resolve(null), bodyReadTimeoutMs)
                if (typeof drainTimer.unref === 'function') drainTimer.unref()
              }),
            ])
          }
          canRetry = replayBody != null
        }
        if (canRetry) {
          attempts.push({ model: key, status: response.status, latency_ms: latencyMs, error: `HTTP ${response.status} (retryable)`, at: new Date().toISOString() })
          continue
        }
        // 📖 B6: the replay copy is unavailable (cap overflowed, or the body
        // could not be buffered in time). Do NOT drop to a synthetic 502/503
        // "unknown error": forward the REAL upstream status and error body,
        // and mark in the ledger why the budgeted retry was skipped.
        replayUnavailable = tee && tee.overflowed() ? 'replay_overflow' : 'body_not_buffered'
        lastStatus = response.status
        attempts.push({
          model: key,
          status: response.status,
          latency_ms: Math.round(performance.now() - startedAt),
          error: `HTTP ${response.status} (retry skipped: ${replayUnavailable})`,
          at: new Date().toISOString(),
        })
        // 📖 Responding with unread request bytes makes Node tear down the
        // socket (RST) and the client loses the error body in flight — drain
        // the remainder first (bounded, best-effort).
        // 📖 S3 (口径): discardRest carries its OWN bodyReadTimeoutMs timer,
        // on top of the drain-phase timer above — worst case for an
        // undrainable body is 2×bodyReadTimeoutMs (see the drain comment).
        if (!req.readableEnded) {
          await Promise.race([
            tee.discardRest(),
            new Promise((resolve) => {
              const discardTimer = setTimeout(() => resolve(null), bodyReadTimeoutMs)
              if (typeof discardTimer.unref === 'function') discardTimer.unref()
            }),
          ])
        }
        const errorHeaders = {}
        response.headers.forEach((value, name) => {
          if (HOP_BY_HOP_RESPONSE_HEADERS.has(name.toLowerCase())) return
          errorHeaders[name] = value
        })
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(response.status, errorHeaders)
          res.end(earlyErrorBody)
        }
        if (isCatalogKey) {
          const verdict = classifyFailure({ status: response.status, retryAfterMs })
          runtime.applyFailureVerdict(key, verdict, {
            detail: `gemini-native HTTP ${response.status} (retry skipped: ${replayUnavailable}): ${url.pathname}`,
            statusCode: response.status,
            latencyMs,
          })
        }
        appendHistoryEntry(runtime, {
          requestId,
          key,
          outcome: 'failed',
          attempts,
          wallMs: Math.round(performance.now() - startedAt),
          stream: isStreamPath,
          replayOverflow: tee ? tee.overflowed() : false,
          replayUnavailable,
        })
        return
      }

      // ─── Final response: forward headers + stream the body ───
      attempts.push({ model: key, status: response.status, latency_ms: latencyMs, error: response.ok ? null : `HTTP ${response.status}`, at: new Date().toISOString() })
      const responseHeaders = {}
      let sawUploadUrl = null
      response.headers.forEach((value, name) => {
        const lower = name.toLowerCase()
        if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) return
        if (lower === 'x-goog-upload-url') {
          sawUploadUrl = value
          return
        }
        responseHeaders[name] = value
      })
      if (sawUploadUrl) {
        responseHeaders['x-goog-upload-url'] = rewriteUploadUrlHeader(sawUploadUrl, externalOrigin)
      }
      res.writeHead(response.status, responseHeaders)
      // 📖 B3 fix: if the upstream body breaks after the headers were sent,
      // the client connection is destroyed (never left hanging) and the
      // request is booked as a stream-interruption failure — never `served`.
      let streamError = null
      // 📖 B5: snapshot client-abandoned BEFORE res.destroy() — our own
      // destroy triggers res 'close', which would otherwise flip `clientGone`
      // and misblame a real upstream break (event-order race).
      let streamClientGone = false
      if (response.body) {
        await new Promise((resolve) => {
          const source = Readable.fromWeb(response.body)
          source.on('error', (error) => {
            streamClientGone = clientGone
            streamError = error
            try { res.destroy() } catch { /* noop */ }
            resolve()
          })
          res.on('close', resolve)
          source.pipe(res)
        })
      } else {
        res.end()
      }

      const wallMs = Math.round(performance.now() - startedAt)
      const replayOverflow = tee ? tee.overflowed() : false
      // 📖 B5: explicit classification, not event-order luck. The client
      // abandoned the stream when the body errored while the client was
      // already gone, or the response closed mid-flight without any upstream
      // error. `writableFinished` separates normal completion — res 'close'
      // also fires after 'finish' — from a premature client-side disconnect.
      const clientAborted = streamClientGone
        || (!streamError && clientGone && !res.writableFinished)
      if (streamError || clientAborted) {
        if (clientAborted) {
          // 📖 B5: a client-side cancel is nobody's fault — never booked as
          // `served`, no markSuccess, and never breaker health damage.
          appendHistoryEntry(runtime, { requestId, key, outcome: 'client_aborted', attempts, wallMs, stream: isStreamPath, replayOverflow })
          return
        }
        // 📖 B3: head sent but the body broke mid-stream — a real upstream
        // break books health damage like a network failure (catalog keys
        // only, see E2).
        if (isCatalogKey) {
          const verdict = classifyFailure({ kind: FAILURE_KINDS.STREAM_STALL })
          runtime.applyFailureVerdict(key, verdict, {
            detail: `gemini-native stream interrupted after headers: ${streamError?.message || String(streamError)}`,
            statusCode: response.status,
            latencyMs,
          })
        }
        appendHistoryEntry(runtime, { requestId, key, outcome: 'failed', attempts, wallMs, stream: isStreamPath, replayOverflow })
        return
      }
      if (response.ok) {
        if (isCatalogKey) runtime.markSuccess(key, latencyMs)
        appendHistoryEntry(runtime, { requestId, key, outcome: 'served', attempts, wallMs, stream: isStreamPath, replayOverflow })
        return
      }
      // 📖 Non-2xx: same failure funnel as the OpenAI chain (breaker damage,
      // quota pauses, probe-window recording all derive from the classifier).
      if (isCatalogKey) {
        const verdict = classifyFailure({ status: response.status, retryAfterMs })
        runtime.applyFailureVerdict(key, verdict, {
          detail: `gemini-native HTTP ${response.status}: ${url.pathname}`,
          statusCode: response.status,
          latencyMs,
        })
      }
      appendHistoryEntry(runtime, { requestId, key, outcome: 'failed', attempts, wallMs, stream: isStreamPath, replayOverflow, replayUnavailable })
      return
    }
  } catch (error) {
    lastStatus = lastStatus ?? null
    lastDetail = error?.message || String(error)
    if (!res.writableEnded) {
      try { res.destroy() } catch { /* noop */ }
    }
  } finally {
    res.removeListener('close', onClientClose)
  }

  // ─── Retries exhausted (or unreachable upstream): respond + book failure ───
  const latencyMs = Math.round(performance.now() - startedAt)
  const wallMs = latencyMs
  if (clientGone) {
    // 📖 B5: the client abandoned the request (their abort/timeout — not an
    // upstream or gateway fault). Never book breaker health damage for it:
    // three impatient SDK timeouts must not open a circuit on a healthy
    // model (and must not make /v1 avoid it either). It is not `served`
    // either: just a visible client-abort entry in the request history.
    appendHistoryEntry(runtime, {
      requestId,
      key,
      outcome: 'client_aborted',
      attempts,
      wallMs,
      stream: isStreamPath,
      replayOverflow: tee ? tee.overflowed() : false,
    })
    return
  }
  if (!res.writableEnded && !res.destroyed) {
    // 📖 E4: 429/408 keep their original status when retries run out (only
    // 5xx and everything else map to 502), so clients can tell rate limiting
    // and timeouts apart from a broken gateway.
    const exhaustedStatus = lastStatus != null && (lastStatus >= 500 || lastStatus === 429 || lastStatus === 408)
      ? lastStatus
      : 502
    sendGeminiError(
      res,
      exhaustedStatus,
      `Gemini native passthrough failed after ${attempts.length} attempt(s): ${lastDetail}`,
      requestId,
    )
  }
  if (isCatalogKey) {
    // 📖 B5: a live client (clientGone === false) reaching this point means a
    // real gateway/upstream fault — `lastStatus == null` (never got headers)
    // books as NETWORK, otherwise the upstream status classifies it.
    const verdict = lastStatus == null
      ? classifyFailure({ kind: FAILURE_KINDS.NETWORK })
      : classifyFailure({ status: lastStatus, retryAfterMs: lastRetryAfterMs })
    runtime.applyFailureVerdict(key, verdict, {
      detail: `gemini-native passthrough failed: ${lastDetail}`,
      statusCode: lastStatus,
      latencyMs,
    })
  }
  appendHistoryEntry(runtime, { requestId, key, outcome: 'failed', attempts, wallMs, stream: isStreamPath, replayOverflow: tee ? tee.overflowed() : false, replayUnavailable })
}
