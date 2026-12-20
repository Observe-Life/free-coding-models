/**
 * @file gemini-native.test.js
 * @description Tests for the Gemini native protocol passthrough provider
 * (/v1beta/* + /upload/*), its engine integration (breaker/history/probe
 * bookkeeping) and the Task A / Task C static changes (Dockerfile digest pin,
 * setup-node 26, web/index.html zh-CN + light, getWebConfigPayload.settings).
 *
 * Upstream is a local mock HTTP server; the passthrough is pointed at it via
 * FCM_GEMINI_NATIVE_UPSTREAM_ORIGIN so no real Google traffic happens.
 */

import { createServer as createHttpServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

import test, { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  isGeminiNativePath,
  extractGeminiAccountingKey,
  rewriteUploadUrlHeader,
  resolveExternalOrigin,
  teeRequestBody,
  GEMINI_NATIVE_FILES_KEY,
} from '../src/core/router-v2/gemini-native.js'
import { createRouterRuntimeForTest, getWebConfigPayload } from '../src/core/router-daemon.js'

// ─── helpers ────────────────────────────────────────────────────────────────

const REPO_ROOT = import.meta.dirname ? `${import.meta.dirname}/..` : new URL('..', import.meta.url).pathname

function createMockUpstream() {
  const requests = []
  const state = { handler: null, earlyHandler: null }
  const server = createHttpServer(async (req, res) => {
    // 📖 B6 test seam: `state.earlyHandler` answers BEFORE the request body is
    // read (one-shot) — simulates an upstream edge that replies 429/5xx
    // without draining a large request body. The early hit is still counted
    // in `requests` (body: null) so attempts can be asserted.
    if (state.earlyHandler) {
      const early = state.earlyHandler
      state.earlyHandler = null
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: null, early: true })
      await early(req, res)
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks),
    }
    requests.push(record)
    if (state.handler) {
      await state.handler(record, res)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 404, message: 'mock: no handler', status: 'NOT_FOUND' } }))
  })
  return { server, requests, state }
}

function listenOnRandomPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    // 📖 Some regression scenarios deliberately leave a connection mid-flight
    // (e.g. an upstream that stalls a response body forever). Without this,
    // server.close() would wait on the dangling socket and hang cleanup.
    try { server.closeAllConnections?.() } catch { /* older Node */ }
    server.close(() => resolve())
  })
}

function createTestRuntime(config) {
  const testId = `${process.pid}-${Math.random().toString(16).slice(2)}`
  return createRouterRuntimeForTest({
    config,
    tokenPath: join(tmpdir(), `fcm-gemini-test-tokens-${testId}.json`),
    coldStoragePath: join(tmpdir(), `fcm-gemini-test-cold-storage-${testId}.json`),
    historyPath: join(tmpdir(), `fcm-gemini-test-history-${testId}.json`),
  })
}

async function withGeminiTestServer(config, fn) {
  const upstream = createMockUpstream()
  const upstreamPort = await listenOnRandomPort(upstream.server)
  const previousOrigin = process.env.FCM_GEMINI_NATIVE_UPSTREAM_ORIGIN
  process.env.FCM_GEMINI_NATIVE_UPSTREAM_ORIGIN = `http://127.0.0.1:${upstreamPort}`

  const runtime = createTestRuntime(config)
  const gateway = createHttpServer((req, res) => void runtime.handleHttp(req, res))
  const gatewayPort = await listenOnRandomPort(gateway)
  runtime.port = gatewayPort
  runtime.server = gateway
  try {
    return await fn({
      runtime,
      upstream,
      baseUrl: `http://127.0.0.1:${gatewayPort}`,
      upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    })
  } finally {
    process.env.FCM_GEMINI_NATIVE_UPSTREAM_ORIGIN = previousOrigin
    try { runtime.coldStorage.flush() } catch {}
    try { runtime.history.flush() } catch {}
    await closeServer(gateway)
    await closeServer(upstream.server)
    try { rmSync(runtime.coldStorage.path, { force: true }) } catch {}
    try { rmSync(runtime.history.path, { force: true }) } catch {}
    try { rmSync(runtime.tokenTracker.path, { force: true }) } catch {}
  }
}

const KEYED_CONFIG = { apiKeys: { googleai: 'test-google-key-123' } }

// ─── Task A: Dockerfile / workflow ──────────────────────────────────────────

describe('Task A: Node 26 base image', () => {
  it('Dockerfile pins node:26-alpine by digest (layer-shared with the NAS local image)', () => {
    const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8')
    assert.match(dockerfile, /^FROM node:26-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f/m)
    assert.doesNotMatch(dockerfile, /^FROM node:20-alpine/m)
  })

  it('docker.yml setup-node uses node-version 26', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'docker.yml'), 'utf8')
    assert.match(workflow, /node-version: '26'/)
    assert.doesNotMatch(workflow, /node-version: '20'/)
  })

  it('Dockerfile installs corepack via npm before corepack enable (node 26 no longer ships it)', () => {
    const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8')
    const npmInstallIdx = dockerfile.indexOf('npm install -g corepack')
    const enableIdx = dockerfile.indexOf('corepack enable')
    assert.notEqual(npmInstallIdx, -1, 'Dockerfile missing `npm install -g corepack`')
    assert.notEqual(enableIdx, -1, 'Dockerfile missing `corepack enable`')
    assert.ok(npmInstallIdx < enableIdx, '`npm install -g corepack` must appear before `corepack enable`')
  })

  it('docker-entrypoint.sh has no node-version-specific logic needing adaptation', () => {
    const script = readFileSync(join(REPO_ROOT, 'docker-entrypoint.sh'), 'utf8')
    assert.doesNotMatch(script, /node:20|node:26|NODE_VERSION|nodejs/)
  })
})

// ─── Task C: upstream defect fixes folded in ────────────────────────────────

describe('Task C: upstream defect fixes', () => {
  it('web/index.html line 2 is lang=zh-CN data-theme=light', () => {
    const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf8').split('\n')
    assert.equal(html[1].includes('lang="zh-CN"'), true, `line 2: ${html[1]}`)
    assert.equal(html[1].includes('data-theme="light"'), true, `line 2: ${html[1]}`)
    assert.equal(html[1].includes('lang="en"'), false)
    assert.equal(html[1].includes('data-theme="dark"'), false)
  })

  it('getWebConfigPayload returns settings from runtime config', () => {
    const runtime = createTestRuntime({ apiKeys: {}, settings: { autoHideBrokenModels: false, someMarker: 'preset-42' } })
    const payload = getWebConfigPayload(runtime)
    assert.ok(payload.settings, 'settings field missing from getWebConfigPayload')
    assert.equal(payload.settings.someMarker, 'preset-42')
    assert.equal(payload.settings.autoHideBrokenModels, false)
  })
})

// ─── Gemini native passthrough: unit helpers ────────────────────────────────

describe('gemini-native helpers', () => {
  it('isGeminiNativePath admits exactly /v1beta and /upload prefixes', () => {
    assert.equal(isGeminiNativePath('/v1beta/models/gemini-2.5-flash:generateContent'), true)
    assert.equal(isGeminiNativePath('/v1beta/models'), true)
    assert.equal(isGeminiNativePath('/v1beta'), true)
    assert.equal(isGeminiNativePath('/upload/v1beta/files'), true)
    assert.equal(isGeminiNativePath('/upload'), true)
    assert.equal(isGeminiNativePath('/v1/chat/completions'), false)
    assert.equal(isGeminiNativePath('/v1betafoo'), false)
    assert.equal(isGeminiNativePath('/uploadfoo'), false)
    assert.equal(isGeminiNativePath('/health'), false)
  })

  it('extractGeminiAccountingKey maps model paths to provider::model and the rest to the files key', () => {
    assert.equal(
      extractGeminiAccountingKey('/v1beta/models/gemini-2.5-flash:generateContent'),
      'googleai/gemini-2.5-flash',
    )
    assert.equal(
      extractGeminiAccountingKey('/v1beta/models/gemini-2.5-flash:streamGenerateContent'),
      'googleai/gemini-2.5-flash',
    )
    assert.equal(
      extractGeminiAccountingKey('/v1beta/models/gemini-2.5-flash'),
      'googleai/gemini-2.5-flash',
    )
    assert.equal(extractGeminiAccountingKey('/v1beta/models'), GEMINI_NATIVE_FILES_KEY)
    assert.equal(extractGeminiAccountingKey('/v1beta/files/file-abc123'), GEMINI_NATIVE_FILES_KEY)
    assert.equal(extractGeminiAccountingKey('/upload/v1beta/files'), GEMINI_NATIVE_FILES_KEY)
    assert.equal(extractGeminiAccountingKey('/v1beta/models/count-tokens-xyz:countTokens'), 'googleai/count-tokens-xyz')
  })

  it('rewriteUploadUrlHeader keeps path + query and swaps the host', () => {
    const rewritten = rewriteUploadUrlHeader(
      'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=abc&upload_protocol=resumable',
      'https://gw.example.com',
    )
    assert.equal(rewritten, 'https://gw.example.com/upload/v1beta/files?upload_id=abc&upload_protocol=resumable')
  })
})

// ─── Gemini native passthrough: integration via real handleHttp ─────────────

describe('gemini-native passthrough integration', () => {
  it('forwards path, query (minus client key) and body; streams the SSE response incrementally; injects x-goog-api-key', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        assert.equal(record.method, 'POST')
        assert.equal(record.url, '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse')
        assert.equal(record.headers['x-goog-api-key'], 'test-google-key-123')
        const sent = JSON.parse(record.body.toString('utf8'))
        assert.equal(sent.contents[0].parts[0].text, 'hello gemini')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"chunk":1}\n\n')
        await delay(250)
        res.write('data: {"chunk":2}\n\n')
        res.end()
      }
      const startedAt = Date.now()
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=CLIENT-KEY`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'hello gemini' }] }] }),
      })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'text/event-stream')

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const first = await reader.read()
      const firstArrival = Date.now() - startedAt
      const firstText = decoder.decode(first.value)
      let full = firstText
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        full += decoder.decode(value)
      }
      const totalTime = Date.now() - startedAt

      assert.equal(full.includes('{"chunk":1}'), true)
      assert.equal(full.includes('{"chunk":2}'), true)
      // 📖 Streaming proof: chunk 2 is written 250ms after chunk 1; a fully
      // buffered proxy would deliver both at once at the end.
      assert.ok(totalTime - firstArrival >= 200, `first chunk at ${firstArrival}ms, done at ${totalTime}ms`)

      // 📖 Accounting: history entry for provider::model, outcome served.
      const entries = runtime.history.recent(10)
      const entry = entries.find((e) => e.model_requested === 'googleai/gemini-2.5-flash')
      assert.ok(entry, 'history entry missing for googleai/gemini-2.5-flash')
      assert.equal(entry.protocol, 'gemini-native')
      assert.equal(entry.outcome, 'served')
    })
  })

  it('returns 503 with a clear message when no googleai key is configured (no upstream hit)', async () => {
    await withGeminiTestServer({ apiKeys: {} }, async ({ upstream, baseUrl }) => {
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 503)
      const payload = await response.json()
      assert.match(payload.error.message, /googleai|GOOGLE_API_KEY/)
      assert.equal(upstream.requests.length, 0)
    })
  })

  it('rewrites x-goog-upload-url host to the gateway external origin (X-Forwarded-*) keeping path+query', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        assert.equal(record.url, '/upload/v1beta/files')
        assert.equal(record.headers['x-goog-api-key'], 'test-google-key-123')
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=abc&upload_protocol=resumable',
        })
        res.end(JSON.stringify({ ok: true }))
      }
      const response = await fetch(`${baseUrl}/upload/v1beta/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'gw.example.com' },
        body: JSON.stringify({ file: { display_name: 'x' } }),
      })
      assert.equal(response.status, 200)
      assert.equal(
        response.headers.get('x-goog-upload-url'),
        'https://gw.example.com/upload/v1beta/files?upload_id=abc&upload_protocol=resumable',
      )
      // 📖 Model-agnostic files call books under the fixed files key.
      const entry = runtime.history.recent(10).find((e) => e.model_requested === GEMINI_NATIVE_FILES_KEY)
      assert.ok(entry, `history entry missing for ${GEMINI_NATIVE_FILES_KEY}`)
      assert.equal(entry.protocol, 'gemini-native')
      assert.equal(entry.outcome, 'served')
    })
  })

  it('/upload/* never auto-retries (resumable sessions are stateful): exactly one upstream request', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      let hits = 0
      upstream.state.handler = async (record, res) => {
        hits += 1
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 500, message: 'mock upload boom', status: 'INTERNAL' } }))
      }
      const response = await fetch(`${baseUrl}/upload/v1beta/files?upload_id=xyz`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'gw.example.com' },
        body: 'file-bytes-here',
      })
      assert.equal(response.status, 500)
      await delay(50)
      assert.equal(hits, 1, `expected exactly 1 upstream request, got ${hits}`)
      // 📖 Failure booked into the breaker ledger (files key, health damage).
      const breaker = runtime.coldStorage.get(GEMINI_NATIVE_FILES_KEY)
      assert.ok(breaker, 'files-key breaker entry missing')
      assert.equal(breaker.consecutiveFailures, 1)
    })
  })

  it('/v1beta generateContent retries 5xx up to the engine attempt budget then serves', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ upstream, baseUrl }) => {
      const statuses = [500, 500]
      upstream.state.handler = async (record, res) => {
        const status = statuses.shift() ?? 200
        res.writeHead(status, { 'content-type': 'application/json' })
        if (status === 200) {
          res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }))
        } else {
          res.end(JSON.stringify({ error: { code: status, message: 'mock boom', status: 'INTERNAL' } }))
        }
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }),
      })
      assert.equal(response.status, 200)
      assert.equal(upstream.requests.length, 3, `expected 3 attempts (2x500 + 1x200), got ${upstream.requests.length}`)
    })
  })

  it('/v1beta plain 4xx never retries (the 429 retry case lives in its own test)', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 400, message: 'bad request', status: 'INVALID_ARGUMENT' } }))
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-2.5-flash:countTokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 400)
      await delay(50)
      assert.equal(upstream.requests.length, 1, 'plain 4xx must not be retried')
    })
  })

  it('repeated passthrough failures enter cold storage; probe success never ends it early', async () => {
    // 📖 Uses a model id from the sources.js googleai catalog (gemini-3.8-flash):
    // breaker/probe bookkeeping is catalog-gated, so a non-catalog id would
    // never trip a breaker here (see the E2 test below).
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      let mode = 'fail'
      upstream.state.handler = async (record, res) => {
        if (record.method === 'GET' && record.url === '/v1beta/models/gemini-3.8-flash') {
          assert.equal(record.headers['x-goog-api-key'], 'test-google-key-123')
          if (mode === 'probe-ok') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ name: 'models/gemini-3.8-flash' }))
          } else {
            res.writeHead(503, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: 503, message: 'down', status: 'UNAVAILABLE' } }))
          }
          return
        }
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 503, message: 'mock down', status: 'UNAVAILABLE' } }))
      }
      const modelKey = 'googleai/gemini-3.8-flash'
      for (let i = 0; i < 3; i += 1) {
        const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [] }),
        })
        assert.equal(response.status, 503)
        await response.text()
      }
      const breaker = runtime.coldStorage.get(modelKey)
      assert.ok(breaker, 'breaker entry missing after failures')
      assert.equal(breaker.state, 'COLD', `expected COLD after 3 failed requests, got ${breaker.state}`)

      // 📖 Native probe: free GET /v1beta/models/<model>, booked like a call.
      // 📖 Probe success is display-only; cold storage ends only when time passes.
      mode = 'probe-ok'
      await runtime.probeCandidate({ provider: 'googleai', model: 'gemini-3.8-flash' })
      const after = runtime.coldStorage.get(modelKey)
      assert.equal(after.state, 'COLD', 'probe success must not release a cold seat early')
      const probeHit = upstream.requests.find((r) => r.method === 'GET' && r.url === '/v1beta/models/gemini-3.8-flash')
      assert.ok(probeHit, 'probe must hit GET /v1beta/models/<model>')
      const probeWindow = runtime.probeWindows.get(modelKey) || []
      assert.equal(probeWindow.length > 0, true, 'probe result must be recorded in the probe window')
    })
  })
})

// ─── Review v1 remediation: B1–B4, E1–E5, S1/S2 regression tests ────────────

describe('gemini-native helpers: review-v1 remediation units', () => {
  it('B1: resolveExternalOrigin defaults to http without X-Forwarded-* (container-direct access)', () => {
    assert.equal(
      resolveExternalOrigin({ headers: { host: 'model-gateway:19280' } }, 19280),
      'http://model-gateway:19280',
      'container-direct Host must produce an http origin (plaintext service)',
    )
    assert.equal(
      resolveExternalOrigin({ headers: { host: '127.0.0.1:19280' } }, 19280),
      'http://127.0.0.1:19280',
    )
    assert.equal(
      resolveExternalOrigin({ headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'gw.example.com' } }, 19280),
      'https://gw.example.com',
      'explicit X-Forwarded-Proto: https still wins',
    )
    assert.equal(
      resolveExternalOrigin({ headers: { host: '10.0.0.5:19280' } }, 19280),
      'http://10.0.0.5:19280',
      'private-IP direct access is http too',
    )
  })

  it('B4: teeRequestBody applies backpressure and drops the replay copy on overflow', async () => {
    class FakeReq extends EventEmitter {
      paused = true
      pause() { this.paused = true }
      resume() { this.paused = false }
      destroy() { this.destroyed = true }
    }
    const req = new FakeReq()
    const tee = teeRequestBody(req, 4)
    const reader = tee.stream.getReader()

    // First consumer pull must resume the inbound request.
    const first = reader.read()
    await delay(10)
    assert.equal(req.paused, false, 'pull must resume the paused request')

    req.emit('data', Buffer.from('abc'))
    assert.equal(new TextDecoder().decode((await first).value), 'abc')

    // 📖 Backpressure: with NO pending read, the enqueued chunk must leave
    // the inbound request paused — a slow upstream consumer throttles the
    // client instead of buffering the whole body in gateway memory.
    await delay(10)
    req.emit('data', Buffer.from('12345'))
    await delay(10)
    assert.equal(req.paused, true, 'no pending pull → req must stay paused after enqueue')
    assert.equal(tee.overflowed(), true, 'overflow must be observable for the history marker')

    const second = reader.read()
    assert.equal(new TextDecoder().decode((await second).value), '12345', 'overflowed bytes still stream through')
    await delay(10)
    req.emit('end')
    assert.equal(tee.replay(), null, 'an overflowed body must never be replayable')
  })

  it('B4: teeRequestBody keeps a bounded replay copy when the body fits the cap', async () => {
    class FakeReq extends EventEmitter {
      paused = true
      pause() { this.paused = true }
      resume() { this.paused = false }
      destroy() { this.destroyed = true }
    }
    const req = new FakeReq()
    const tee = teeRequestBody(req, 1024)
    const reader = tee.stream.getReader()
    let received = ''
    const consume = (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += new TextDecoder().decode(value)
      }
    })()
    await delay(10)
    req.emit('data', Buffer.from('hello '))
    await delay(10)
    req.emit('data', Buffer.from('world'))
    await delay(10)
    req.emit('end')
    await consume
    assert.equal(received, 'hello world')
    assert.equal(tee.overflowed(), false)
    assert.equal(tee.replay().toString('utf8'), 'hello world')
  })
})

describe('gemini-native passthrough: review-v1 remediation integration', () => {
  it('B1: rewrites x-goog-upload-url to the http origin end-to-end when no X-Forwarded-Proto is present', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        assert.equal(record.url, '/upload/v1beta/files')
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=abc&upload_protocol=resumable',
        })
        res.end('{}')
      }
      // 📖 Container-network caller: the gateway answers as
      // `model-gateway:19280` (X-Forwarded-Host) but NO proxy declares an
      // https hop (no X-Forwarded-Proto). The rewrite must stay on http so
      // the resumable PUT can connect. (A plain `Host: model-gateway:19280`
      // header with no forwarded headers is covered by the resolveExternalOrigin
      // unit test — the daemon's Host guard is a deployment-side concern.)
      const response = await fetch(`${baseUrl}/upload/v1beta/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-host': 'model-gateway:19280' },
        body: JSON.stringify({ file: { display_name: 'x' } }),
      })
      assert.equal(response.status, 200)
      assert.equal(
        response.headers.get('x-goog-upload-url'),
        'http://model-gateway:19280/upload/v1beta/files?upload_id=abc&upload_protocol=resumable',
      )
    })
  })

  it('B2: strips authorization/x-api-key/cookie/x-fcm-*/x-request-id before forwarding upstream', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        for (const header of ['authorization', 'x-api-key', 'cookie', 'x-request-id']) {
          assert.equal(record.headers[header], undefined, `${header} must never reach upstream`)
        }
        const forwarded = Object.keys(record.headers)
        assert.equal(
          forwarded.some((name) => name.startsWith('x-fcm-')),
          false,
          'x-fcm-* internal headers must never reach upstream',
        )
        assert.equal(record.headers['x-goog-api-key'], 'test-google-key-123', 'the configured key is authoritative')
        assert.equal(record.url.includes('CLIENT-KEY-LEAK'), false, 'client ?key= must be stripped from the query')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent?key=CLIENT-KEY-LEAK`, {
        method: 'POST',
        headers: {
          'authorization': 'Bearer SUPER-SECRET-ROUTER-TOKEN',
          'x-api-key': 'SUPER-SECRET-ROUTER-TOKEN',
          'cookie': 'session=abc; fcm=1',
          'x-fcm-internal-marker': 'do-not-forward',
          'x-request-id': 'req-internal-1',
          'x-goog-api-key': 'CLIENT-GOOG-KEY',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 200)
    })
  })

  it('B3: a mid-stream upstream failure is booked as failed (never served) and ends the client connection', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"chunk":1}\n\n')
        // 📖 Simulate the upstream dying mid-stream: headers sent, body cut.
        setTimeout(() => res.socket.destroy(), 30)
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 200, 'headers were already forwarded before the break')
      let readError = null
      try {
        for await (const chunk of response.body) void chunk
      } catch (error) {
        readError = error
      }
      assert.ok(readError, 'the client must observe the broken stream instead of hanging')
      await delay(100)
      const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
      assert.ok(entry, 'history entry missing for the interrupted stream')
      assert.equal(entry.outcome, 'failed', 'an interrupted stream must never be booked as served')
      const breaker = runtime.coldStorage.get('googleai/gemini-3.8-flash')
      assert.ok(breaker, 'breaker entry missing after the interrupted stream')
      assert.ok(breaker.consecutiveFailures >= 1, 'stream interruption must damage health like a network failure')
    })
  }, { timeout: 15000 })

  it('B4: oversized bodies keep a single attempt, stay http-clean, and are marked replay_overflow in history', async () => {
    const previous = process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB
    process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB = '1'
    try {
      await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
        upstream.state.handler = async (record, res) => {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 500, message: 'mock boom', status: 'INTERNAL' } }))
        }
        const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: Buffer.alloc(2 * 1024 * 1024, 0x61), // 2MB > the 1MB cap
        })
        assert.equal(response.status, 500)
        await response.text()
        assert.equal(upstream.requests.length, 1, 'a body past the replay cap must keep exactly one attempt')
        const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
        assert.ok(entry, 'history entry missing')
        assert.equal(entry.replay_overflow, true, 'the lost retry capability must be visible in history')
      })
    } finally {
      if (previous === undefined) delete process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB
      else process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB = previous
    }
  }, { timeout: 20000 })

  it('E1: fast-fails with 503 and zero upstream hits while the catalog model is in cold storage', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 503, message: 'mock down', status: 'UNAVAILABLE' } }))
      }
      for (let i = 0; i < 3; i += 1) {
        const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [] }),
        })
        await response.text()
      }
      assert.equal(runtime.coldStorage.get('googleai/gemini-3.8-flash')?.state, 'COLD', 'setup: seat must be COLD')
      const postsBefore = upstream.requests.filter((r) => r.method === 'POST').length
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 503, 'COLD seat fast-fails with 503')
      const payload = await response.json()
      assert.match(payload.error.message, /cold storage/i)
      assert.equal(
        upstream.requests.filter((r) => r.method === 'POST').length,
        postsBefore,
        'a COLD seat must not touch the upstream',
      )
    })
  })

  it('E1+S1: fast-fails while quota-paused and backfills the upstream Retry-After window', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' })
        res.end(JSON.stringify({ error: { code: 429, message: 'rate limited', status: 'RESOURCE_EXHAUSTED' } }))
      }
      const first = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(first.status, 429)
      await first.text()
      const pause = runtime.quotaPauses.get('googleai/gemini-3.8-flash')
      assert.ok(pause, '429 must open a quota pause')
      assert.equal(pause.retry_after_ms, 60000, 'S1: the upstream Retry-After (60s) must backfill the pause window')

      const postsBefore = upstream.requests.filter((r) => r.method === 'POST').length
      const second = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(second.status, 503, 'quota-paused models fast-fail with 503')
      await second.text()
      assert.equal(
        upstream.requests.filter((r) => r.method === 'POST').length,
        postsBefore,
        'a quota-paused model must not touch the upstream',
      )
    })
  })

  it('E2: non-catalog models are served normally but never book breaker/probe keys', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }))
      }
      const response = await fetch(`${baseUrl}/v1beta/models/totally-made-up-model:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 200, 'non-catalog models are still served 1:1')
      const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/totally-made-up-model')
      assert.ok(entry, 'history is still booked for non-catalog models')
      assert.equal(entry.outcome, 'served')
      assert.ok(!runtime.coldStorage.get('googleai/totally-made-up-model'), 'no breaker key for non-catalog models')
      assert.equal(runtime.probeWindows.has('googleai/totally-made-up-model'), false, 'no probe window for non-catalog models')
    })
  })

  it('E2: a failed non-catalog model call must not create a breaker entry either', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 503, message: 'mock down', status: 'UNAVAILABLE' } }))
      }
      const response = await fetch(`${baseUrl}/v1beta/models/another-made-up-model:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 503)
      await response.text()
      assert.ok(!runtime.coldStorage.get('googleai/another-made-up-model'), 'failures of non-catalog models must not ensure breakers')
    })
  })

  it('E3: the exact /upload path gets upload semantics (single attempt, never retried)', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 500, message: 'mock upload boom', status: 'INTERNAL' } }))
      }
      const response = await fetch(`${baseUrl}/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file: { display_name: 'x' } }),
      })
      assert.equal(response.status, 500)
      await delay(50)
      assert.equal(upstream.requests.length, 1, `exact /upload must not be retried, got ${upstream.requests.length}`)
    })
  })

  it('E4: keeps the original 408 status after the retry budget is exhausted (POST with a replayable body)', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        assert.equal(record.method, 'POST', 'E4 must exercise the retrying POST path, not the bodyless GET path')
        res.writeHead(408, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 408, message: 'mock timeout', status: 'DEADLINE_EXCEEDED' } }))
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 408, '429/408 must keep their original status, not be rewritten to 502')
      await response.text()
      // 📖 The point of E4 is "retries exhausted": the full attempt budget
      // must have been spent against the upstream before the 408 is kept.
      const expectedAttempts = Math.min(1 + runtime.routerConfig().failover.maxRetries, 6)
      assert.equal(
        upstream.requests.length,
        expectedAttempts,
        `the retry budget must be exhausted, got ${upstream.requests.length} of ${expectedAttempts}`,
      )
    })
  })

  it('E5: a real 429 is retried within the attempt budget and then succeeds', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ upstream, baseUrl }) => {
      const statuses = [429]
      upstream.state.handler = async (record, res) => {
        const status = statuses.shift() ?? 200
        if (status === 200) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }))
        } else {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: status, message: 'rate limited', status: 'RESOURCE_EXHAUSTED' } }))
        }
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(response.status, 200)
      assert.equal(upstream.requests.length, 2, `expected 2 attempts (1x429 + 1x200), got ${upstream.requests.length}`)
    })
  })

  it('E5: strips ?key= across multi-param, percent-encoded and header+query combinations', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        assert.equal(record.url.includes('SECRET'), false, `client key must not leak upstream: ${record.url}`)
        assert.equal(record.headers['x-goog-api-key'], 'test-google-key-123')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      }
      const doPost = async (query, extraHeaders = {}) => {
        const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent${query}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...extraHeaders },
          body: JSON.stringify({ contents: [] }),
        })
        assert.equal(response.status, 200)
        await response.text()
      }
      // multi-param (key in the middle)
      await doPost('?alt=sse&key=SECRET&other=1')
      // percent-encoded param name
      await doPost('?alt=sse&%6Bey=SECRET&other=1')
      // key only
      await doPost('?key=SECRET')
      // header + query combo (client header must be replaced by the configured key)
      await doPost('?alt=sse&key=SECRET', { 'x-goog-api-key': 'SECRET' })
      assert.equal(upstream.requests.length, 4, 'all four variants must reach the upstream exactly once each')
    })
  })
})

// ─── Review v2 remediation: B5/B6/B7 regression tests ───────────────────────

describe('gemini-native passthrough: review-v2 remediation', () => {
  it('B5: three client aborts before the upstream answers never damage health (seat stays NORMAL, no fast-fail)', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        // 📖 The upstream is healthy and just slow; the client gives up first.
        await delay(500)
        if (res.destroyed || res.socket?.destroyed) return
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      }
      const modelKey = 'googleai/gemini-3.8-flash'
      for (let i = 0; i < 3; i += 1) {
        const ac = new AbortController()
        const killer = setTimeout(() => ac.abort(), 50)
        try {
          const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ contents: [] }),
            signal: ac.signal,
          })
          await response.text()
        } catch { /* expected: the client aborted */ }
        clearTimeout(killer)
        await delay(150)
      }
      const breaker = runtime.coldStorage.get(modelKey)
      assert.ok(
        !breaker || (breaker.state === 'NORMAL' && breaker.consecutiveFailures === 0),
        `client aborts must not damage health: ${JSON.stringify(breaker)}`,
      )
      const entries = runtime.history.recent(10).filter((e) => e.model_requested === modelKey)
      assert.equal(entries.length, 3, `expected 3 abort ledger entries, got ${entries.length}`)
      for (const entry of entries) {
        assert.equal(entry.outcome, 'client_aborted', `a client abort must be marked, not served/failed: ${entry.outcome}`)
        assert.equal(entry.served_model, null, 'a client abort is not a served request')
      }
      // 📖 Behavioral proof: the healthy model still serves (no false COLD).
      const healthy = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      })
      assert.equal(healthy.status, 200, 'after 3 client aborts a healthy model must still serve, not fast-fail 503')
      await healthy.text()
    })
  }, { timeout: 20000 })

  it('B5: a client abort mid-stream is booked client_aborted — never served, no health damage', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      upstream.state.handler = async (record, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"chunk":1}\n\n')
        // 📖 Stream stays open; the client will abort it.
      }
      const ac = new AbortController()
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
        signal: ac.signal,
      })
      assert.equal(response.status, 200)
      const reader = response.body.getReader()
      await reader.read() // first chunk arrived; the stream is mid-flight
      ac.abort()
      try {
        for (;;) {
          const { done } = await reader.read()
          if (done) break
        }
      } catch { /* expected: aborted */ }
      await delay(150)
      const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
      assert.ok(entry, 'history entry missing for the aborted stream')
      assert.equal(entry.outcome, 'client_aborted', `a mid-stream client abort must not be served: ${entry.outcome}`)
      const breaker = runtime.coldStorage.get('googleai/gemini-3.8-flash')
      assert.ok(
        !breaker || (breaker.state === 'NORMAL' && breaker.consecutiveFailures === 0),
        `a client abort must not reset nor damage health: ${JSON.stringify(breaker)}`,
      )
    })
  }, { timeout: 15000 })

  it('B6: upstream answers 500 before the 4MB body is drained — the gateway drains the body and retries, then serves', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      const payload = JSON.stringify({ contents: [{ parts: [{ text: 'x'.repeat(4 * 1024 * 1024) }] }] })
      // 📖 Hit 1: the upstream edge replies 500 WITHOUT reading the request
      // body (Google edge quota/overload behavior). Hit 2 must carry the
      // complete body after the gateway drains it for the replay copy.
      upstream.state.earlyHandler = async (record, res) => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 500, message: 'mock early boom', status: 'INTERNAL' } }))
      }
      upstream.state.handler = async (record, res) => {
        assert.equal(
          record.body.length,
          Buffer.byteLength(payload),
          `the retried attempt must carry the complete body, got ${record.body.length}`,
        )
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }))
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      })
      assert.equal(response.status, 200, 'an early 500 with a drainable body must be retried, not dropped')
      await response.text()
      assert.equal(upstream.requests.length, 2, `expected early-500 hit + successful retry, got ${upstream.requests.length}`)
      const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
      assert.ok(entry, 'history entry missing')
      assert.equal(entry.outcome, 'served')
    })
  }, { timeout: 30000 })

  it('B6: upstream answers 429 before the 2MB body is drained — retried within the budget and succeeds', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      const payload = JSON.stringify({ contents: [{ parts: [{ text: 'y'.repeat(2 * 1024 * 1024) }] }] })
      upstream.state.earlyHandler = async (record, res) => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
        res.end(JSON.stringify({ error: { code: 429, message: 'rate limited', status: 'RESOURCE_EXHAUSTED' } }))
      }
      upstream.state.handler = async (record, res) => {
        assert.equal(record.body.length, Buffer.byteLength(payload), 'the retried attempt must carry the complete body')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }))
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      })
      assert.equal(response.status, 200, 'an early 429 with a drainable body must be retried, not dropped')
      await response.text()
      assert.equal(upstream.requests.length, 2, `expected early-429 hit + successful retry, got ${upstream.requests.length}`)
      const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
      assert.ok(entry, 'history entry missing')
      assert.equal(entry.outcome, 'served')
    })
  }, { timeout: 30000 })

  it('B6: early 500 with a body past the replay cap — the real upstream error is forwarded, the skip is marked in history', async () => {
    const previous = process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB
    process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB = '1' // 1MB cap, 2MB body
    try {
      await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
        const errorPayload = JSON.stringify({ error: { code: 500, message: 'mock early boom', status: 'INTERNAL' } })
        upstream.state.earlyHandler = async (record, res) => {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(errorPayload)
        }
        const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: Buffer.alloc(2 * 1024 * 1024, 0x61),
        })
        assert.equal(response.status, 500, 'the real upstream status must reach the client, not a synthetic 502/503')
        const body = await response.text()
        assert.match(body, /mock early boom/, 'the real upstream error body must be forwarded, not "unknown error"')
        assert.equal(upstream.requests.length, 1, 'an undrainable replay copy keeps a single attempt')
        const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
        assert.ok(entry, 'history entry missing')
        assert.equal(entry.replay_overflow, true, 'the cap overflow must be visible in history')
        assert.equal(entry.replay_unavailable, 'replay_overflow', 'the replay-unavailable reason must be visible in history')
      })
    } finally {
      if (previous === undefined) delete process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB
      else process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB = previous
    }
  }, { timeout: 20000 })

  it('B7: a bodyless GET retries a retryable 503 and succeeds within the budget', async () => {
    await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
      const statuses = [503]
      upstream.state.handler = async (record, res) => {
        assert.equal(record.method, 'GET')
        const status = statuses.shift() ?? 200
        if (status === 200) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ models: [{ name: 'models/gemini-3.8-flash' }] }))
        } else {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: status, message: 'mock down', status: 'UNAVAILABLE' } }))
        }
      }
      const response = await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash`, { method: 'GET' })
      assert.equal(response.status, 200, 'a bodyless GET must retry a retryable failure by re-sending the request')
      await response.text()
      assert.equal(upstream.requests.length, 2, `expected 2 attempts (1x503 + 1x200), got ${upstream.requests.length}`)
      const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
      assert.ok(entry, 'history entry missing')
      assert.equal(entry.outcome, 'served')
    })
  })
})

// ─── Review v3 remediation: S1/S2 regression tests ──────────────────────────

describe('gemini-native passthrough: review-v3 remediation', () => {
  it('S1: a retryable error body that stalls mid-flight is bounded by bodyReadTimeoutMs — the client gets a result, not an undici-default hang', async () => {
    await withGeminiTestServer(
      // 📖 bodyReadTimeoutMs clamps at 5000 minimum, so the timeout gate is
      // observable at the 5s scale without waiting for undici's 300s default.
      { apiKeys: { googleai: 'test-google-key-123' }, router: { failover: { bodyReadTimeoutMs: 5000 } } },
      async ({ runtime, upstream, baseUrl }) => {
        // 📖 Probe E shape: the upstream answers 500 headers immediately but
        // only half the error body — then stops sending forever. Before the
        // S1 fix nothing bounded `response.arrayBuffer()` after the header
        // timer was cleared, so the client hung until IT aborted.
        upstream.state.earlyHandler = async (record, res) => {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.write(JSON.stringify({ error: { code: 500, message: 'mock half error body' } }))
          // deliberately never res.end(): the error body stalls forever
        }
        upstream.state.handler = async (record, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }))
        }
        const started = Date.now()
        // 📖 Race the gateway request against a generous guard deadline so a
        // regression fails FAST with a clear message (the pre-fix behavior is
        // "wait for undici's 300s bodyTimeout or the client's own abort").
        const raced = await Promise.race([
          fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ contents: [] }),
          }).then(
            (response) => ({ kind: 'response', response }),
            () => ({ kind: 'request-error' }),
          ),
          delay(11000).then(() => ({ kind: 'deadline' })),
        ])
        assert.notEqual(
          raced.kind,
          'deadline',
          'the stalled error body must be bounded by bodyReadTimeoutMs — the client must get a result within seconds, not hang',
        )
        assert.equal(raced.kind, 'response', 'the request must complete on the retry path, not error out')
        const response = raced.response
        const elapsedMs = Date.now() - started
        assert.equal(response.status, 200, 'after the error-body read timeout the budgeted retry must proceed')
        await response.text()
        // 📖 The result must arrive at the bodyReadTimeoutMs scale (5s here):
        // not instantly (the timeout must actually gate the stalled read),
        // and far below undici's 300s default bodyTimeout.
        assert.ok(elapsedMs >= 4500, `the timeout must actually gate the stalled read, got ${elapsedMs}ms`)
        assert.ok(elapsedMs < 9000, `the client must be unblocked at the bodyReadTimeoutMs scale, got ${elapsedMs}ms`)
        assert.equal(upstream.requests.length, 2, `expected the stalled 500 hit + the retry, got ${upstream.requests.length}`)
        const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
        assert.ok(entry, 'history entry missing')
        assert.equal(entry.outcome, 'served')
      },
    )
  }, { timeout: 30000 })

  it('S2: a client disconnect while a too-large error body is being read books client_aborted — no drain, no health damage', async () => {
    const previous = process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB
    process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB = '1' // 1MB cap, 2MB body
    try {
      await withGeminiTestServer(KEYED_CONFIG, async ({ runtime, upstream, baseUrl }) => {
        // 📖 Probe C shape: the upstream answers 500 headers early, completes
        // the error body only 400ms later, and the client already left at
        // ~100ms; the body past the replay cap makes a retry impossible.
        // Before the S2 fix this booked `failed` + applyFailureVerdict even
        // though the client was gone (B5 semantics violated).
        upstream.state.earlyHandler = async (record, res) => {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.write(JSON.stringify({ error: { code: 500, message: 'mock slow error body' } }))
          await delay(400)
          try { res.end(JSON.stringify({ tail: true })) } catch { /* peer may be gone */ }
        }
        const ac = new AbortController()
        const killer = setTimeout(() => ac.abort(), 100)
        try {
          await fetch(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: Buffer.alloc(2 * 1024 * 1024, 0x62),
            signal: ac.signal,
          })
        } catch { /* expected: the client aborted */ }
        clearTimeout(killer)
        await delay(600)
        assert.equal(upstream.requests.length, 1, 'a departed client must get exactly one upstream attempt (no drain/retry)')
        const entry = runtime.history.recent(10).find((e) => e.model_requested === 'googleai/gemini-3.8-flash')
        assert.ok(entry, 'history entry missing')
        assert.equal(entry.outcome, 'client_aborted', `a departed client must be booked client_aborted, got ${entry.outcome}`)
        const breaker = runtime.coldStorage.get('googleai/gemini-3.8-flash')
        assert.ok(
          !breaker || (breaker.state === 'NORMAL' && breaker.consecutiveFailures === 0),
          `a client abort while the error body is being read must not damage health: ${JSON.stringify(breaker)}`,
        )
      })
    } finally {
      if (previous === undefined) delete process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB
      else process.env.FCM_GEMINI_NATIVE_REPLAY_CAP_MB = previous
    }
  }, { timeout: 20000 })
})
