/**
 * @file cold-storage.test.js
 * @description Acceptance tests for the line cold-storage mechanism (K1).
 *
 * 八条验收尺：
 *   1. 连败 3 次入冷藏；额度类失败一次即入。
 *   2. 冷藏期间该席在任何调用/轮换中零请求。
 *   3. 全组冷藏报「没有可用线路」，错误体含各席冷藏到期信息。
 *   4. 到期自动归位；归位后再连败 3 次再入。
 *   5. 默认 24h、全局配置与按组覆盖生效、非法值回退。
 *   6. 落盘持久：写入→重载→状态与到期时间不变。
 *   7. 面板/TUI 渲染「冷藏中·原因·解卡时间」；旧熔断态清除。
 *   8. 全量 pnpm test 零回归（由收尾日志证明）。
 */

import test, { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { sources } from '../sources.js'
import { DEFAULT_ROUTER_SETTINGS, normalizeRouterConfig } from '../src/core/config.js'
import { ColdStorageStore, COLD_STORAGE_FAILURE_THRESHOLD } from '../src/core/router-v2/cold-storage-store.js'
import { RouterRuntime } from '../src/core/router-daemon.js'
import { classifyFailure } from '../src/core/router-v2/failure-classifier.js'
import { renderRouterV2Dashboard } from '../src/core/router-v2/tui-dashboard.js'
import { setLocale } from '../src/core/i18n/index.js'

const DAY_MS = 24 * 60 * 60 * 1000

function tmpStorePath() {
  return join(tmpdir(), `fcm-cold-store-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
}

describe('cold storage: config (验收尺 5)', () => {
  it('defaults the global cold duration to 24 hours and keeps the threshold fixed at 3', () => {
    assert.equal(DEFAULT_ROUTER_SETTINGS.coldStorage.durationMs, DAY_MS)
    assert.equal(COLD_STORAGE_FAILURE_THRESHOLD, 3)
    const router = normalizeRouterConfig({ sets: { s: { name: 's', models: [] } } })
    assert.equal(router.coldStorage.durationMs, DAY_MS)
  })

  it('accepts global durationMs and per-group coldStorageDurationMs overrides', () => {
    const router = normalizeRouterConfig({
      coldStorage: { durationMs: 5000 },
      sets: {
        overridden: { name: 'overridden', models: [], coldStorageDurationMs: 7000 },
        inherited: { name: 'inherited', models: [] },
      },
    })
    assert.equal(router.coldStorage.durationMs, 5000)
    assert.equal(router.sets.overridden.coldStorageDurationMs, 7000)
    assert.equal(router.sets.inherited.coldStorageDurationMs, null)
  })

  it('falls back to the 24h default for illegal global values', () => {
    for (const bad of ['abc', -1, 0, null, undefined, NaN, Infinity, {}, []]) {
      const router = normalizeRouterConfig({
        coldStorage: { durationMs: bad },
        sets: { s: { name: 's', models: [] } },
      })
      assert.equal(router.coldStorage.durationMs, DAY_MS, `illegal global duration ${String(bad)} must fall back to 24h`)
    }
  })

  it('falls back to the global value for illegal per-group values', () => {
    for (const bad of ['abc', -1, 0, NaN, Infinity, {}, []]) {
      const router = normalizeRouterConfig({
        coldStorage: { durationMs: 5000 },
        sets: { s: { name: 's', models: [], coldStorageDurationMs: bad } },
      })
      assert.equal(router.sets.s.coldStorageDurationMs, null, `illegal group duration ${String(bad)} must fall back to global`)
    }
  })
})

describe('cold storage: store (验收尺 1/4/6)', () => {
  it('enters cold storage after 3 consecutive failures with reason and expiry', () => {
    const path = tmpStorePath()
    let now = 1_000_000
    try {
      const store = new ColdStorageStore({ path, logger: null, now: () => now })
      store.markFailure('groq/a', { detail: 'boom 1', durationMs: 5000 })
      store.markFailure('groq/a', { detail: 'boom 2', durationMs: 5000 })
      assert.equal(store.get('groq/a').state, 'NORMAL')
      assert.equal(store.get('groq/a').consecutiveFailures, 2)
      const result = store.markFailure('groq/a', { detail: 'boom 3', durationMs: 5000 })
      const entry = store.get('groq/a')
      assert.equal(entry.state, 'COLD')
      assert.equal(entry.coldReason, 'boom 3')
      assert.equal(entry.coldSince, now)
      assert.equal(entry.coldUntil, now + 5000)
      assert.equal(result.enteredCold, true)
    } finally {
      rmSync(path, { force: true })
    }
  })

  it('enters cold storage immediately on a quota-class failure', () => {
    const path = tmpStorePath()
    try {
      const store = new ColdStorageStore({ path, logger: null, now: () => 1000 })
      const result = store.markFailure('groq/a', { detail: 'quota exhausted', immediate: true, durationMs: 5000 })
      const entry = store.get('groq/a')
      assert.equal(entry.state, 'COLD')
      assert.equal(entry.consecutiveFailures, 1)
      assert.equal(entry.coldUntil, 6000)
      assert.equal(result.enteredCold, true)
    } finally {
      rmSync(path, { force: true })
    }
  })

  it('returns to normal automatically once the cold deadline passes, then re-enters after 3 more failures', () => {
    const path = tmpStorePath()
    let now = 10_000
    try {
      const store = new ColdStorageStore({ path, logger: null, now: () => now })
      for (let i = 0; i < 3; i += 1) store.markFailure('groq/a', { detail: 'boom', durationMs: 2000 })
      assert.equal(store.get('groq/a').state, 'COLD')
      now += 1999
      assert.equal(store.evaluate('groq/a').state, 'COLD', 'must stay cold until the deadline')
      now += 1
      const restored = store.evaluate('groq/a')
      assert.equal(restored.state, 'NORMAL', 'expiry must return the seat to normal unconditionally')
      assert.equal(restored.consecutiveFailures, 0)
      assert.equal(restored.coldUntil, null)
      store.markFailure('groq/a', { detail: 'again 1', durationMs: 2000 })
      store.markFailure('groq/a', { detail: 'again 2', durationMs: 2000 })
      assert.equal(store.get('groq/a').state, 'NORMAL')
      store.markFailure('groq/a', { detail: 'again 3', durationMs: 2000 })
      assert.equal(store.get('groq/a').state, 'COLD', 'a second 3-failure streak re-enters cold storage')
    } finally {
      rmSync(path, { force: true })
    }
  })

  it('persists state and expiry across reloads (JSON ledger)', () => {
    const path = tmpStorePath()
    const now = 42_000
    try {
      const first = new ColdStorageStore({ path, logger: null, now: () => now })
      for (let i = 0; i < 3; i += 1) first.markFailure('groq/a', { detail: 'boom', durationMs: DAY_MS })
      first.flush()
      const second = new ColdStorageStore({ path, logger: null, now: () => now })
      const restored = second.get('groq/a')
      assert.ok(restored, 'cold entry must survive reload')
      assert.equal(restored.state, 'COLD')
      assert.equal(restored.coldReason, 'boom')
      assert.equal(restored.coldSince, now)
      assert.equal(restored.coldUntil, now + DAY_MS)
      assert.equal(restored.consecutiveFailures, 3)
    } finally {
      rmSync(path, { force: true })
    }
  })

  it('a success during cold storage never releases the seat early', () => {
    const path = tmpStorePath()
    const now = 1000
    try {
      const store = new ColdStorageStore({ path, logger: null, now: () => now })
      for (let i = 0; i < 3; i += 1) store.markFailure('groq/a', { detail: 'boom', durationMs: 5000 })
      store.markSuccess('groq/a')
      assert.equal(store.get('groq/a').state, 'COLD', 'only the clock may end cold storage')
      assert.equal(store.get('groq/a').coldUntil, 6000)
    } finally {
      rmSync(path, { force: true })
    }
  })
})

describe('cold storage: old breaker state is gone (验收尺 7)', () => {
  it('removes the old breaker store and exposes no legacy circuit states in src/web', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    assert.equal(existsSync(join(root, 'src/core/router-v2/breaker-store.js')), false, 'breaker-store.js must be retired')
    assert.equal(existsSync(join(root, 'src/core/router-v2/cold-storage-store.js')), true)
    const files = [
      'src/core/router-daemon.js',
      'src/core/router-v2/cold-storage-store.js',
      'src/core/router-v2/tui-dashboard.js',
      'src/core/router-dashboard.js',
      'src/core/config.js',
      'web/src/components/router/RouterView.jsx',
      'web/src/components/router/RouterV2View.jsx',
      'src/tui/cli-help.js',
    ]
    for (const rel of files) {
      const text = readFileSync(join(root, rel), 'utf8')
      for (const legacy of ['DEGRADED', 'HALF_OPEN', "'OPEN'", '"OPEN"', "'CLOSED'", '"CLOSED"', 'circuit_open', 'backoffMultiplier', 'tripCount']) {
        assert.equal(text.includes(legacy), false, `${rel} must not contain legacy breaker token ${legacy}`)
      }
    }
  })
})

describe('cold storage: TUI panel render (验收尺 7)', () => {
  it('renders 冷藏中·原因·解卡时间 for a cold seat and 正常 for a normal seat', () => {
    setLocale('zh-CN')
    const until = '2026-12-21T09:30:00.000Z'
    const stats = {
      ok: true,
      uptimeSeconds: 60,
      requestsRouted: 1,
      failover: { contentValidation: 'strict' },
      modelStates: { NORMAL: 1, COLD: 1, AUTH_ERROR: 0, QUOTA_PAUSED: 0 },
      models: [
        { key: 'groq/a', provider: 'groq', model: 'a', priority: 1, state: 'NORMAL', uptime: 1, last_error: null },
        { key: 'nvidia/b', provider: 'nvidia', model: 'b', priority: 2, state: 'COLD', uptime: 0.5, last_error: 'HTTP 503', cold_reason: 'HTTP 503', cold_until: until, cold_since: '2026-12-20T09:30:00.000Z' },
      ],
      routingOrder: [
        { key: 'groq/a', provider: 'groq', model: 'a', priority: 1, state: 'NORMAL', score: 1 },
      ],
      quotaPauses: [],
    }
    const out = renderRouterV2Dashboard({
      routerV2Status: 'ready',
      routerV2Stats: stats,
      routerV2History: { entries: [] },
      terminalCols: 140,
      terminalRows: 60,
    })
    const plain = out.replace(/\x1b\[[0-9;]*m/g, '')
    assert.ok(plain.includes('正常'), 'normal seat must render 正常')
    assert.ok(plain.includes('冷藏中'), 'cold seat must render 冷藏中')
    assert.ok(plain.includes('HTTP 503'), 'cold reason must be shown')
    const localTime = new Date(until).toLocaleTimeString()
    assert.ok(plain.includes(localTime) || plain.includes(localTime.slice(0, 5)), `cold unlock time must be shown (${localTime})`)
    assert.ok(plain.includes('nvidia/b'), 'cold seat must still be listed on the panel')
  })
})

// ─── Route-level harness (real HTTP router + mock upstream counters) ─────────

const TEST_MODELS = Object.freeze({
  groq: 'openai/gpt-oss-120b',
  nvidia: 'z-ai/glm-5.3-flash',
})

function listenOnRandomPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.() } catch { /* older node */ }
    server.close(() => resolve())
  })
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function withMockProvider(responder, fn) {
  const requests = []
  const server = createHttpServer(async (req, res) => {
    const bodyText = await readRequestBody(req)
    requests.push({ method: req.method, url: req.url, body: bodyText ? JSON.parse(bodyText) : null })
    const response = await responder(req, res)
    if (!response || res.writableEnded || res.destroyed) return
    res.writeHead(response.status ?? 200, response.headers || { 'content-type': 'application/json' })
    res.end(JSON.stringify(response.body ?? { id: 'chatcmpl-test', choices: [] }))
  })
  const port = await listenOnRandomPort(server)
  try {
    return await fn({ requests, url: `http://127.0.0.1:${port}/v1/chat/completions`, port })
  } finally {
    await closeServer(server)
  }
}

async function withSourceUrls(overrides, fn) {
  const originals = new Map()
  for (const [provider, url] of Object.entries(overrides)) {
    originals.set(provider, sources[provider]?.url)
    sources[provider].url = url
  }
  try {
    return await fn()
  } finally {
    for (const [provider, url] of originals) sources[provider].url = url
  }
}

function okBody(id = 'chatcmpl-ok') {
  return {
    id,
    choices: [{ message: { role: 'assistant', content: 'real answer' } }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  }
}

function buildColdTestConfig(models, overrides = {}) {
  const router = normalizeRouterConfig({
    ...DEFAULT_ROUTER_SETTINGS,
    enabled: true,
    onboardingSeen: true,
    activeSet: 'test-set',
    prePrompt: { enabled: false, text: '' },
    sets: {
      'test-set': {
        name: 'test-set',
        created: '2026-12-20T00:00:00.000Z',
        models,
        familyFailover: overrides.familyFailover,
        crossModelFallback: overrides.crossModelFallback,
        coldStorageDurationMs: overrides.coldStorageDurationMs,
      },
    },
    failover: {
      ...DEFAULT_ROUTER_SETTINGS.failover,
      maxRetries: overrides.maxRetries ?? 0,
      requestTimeoutMs: overrides.requestTimeoutMs ?? 1500,
      streamStallTimeoutMs: overrides.streamStallTimeoutMs ?? 300,
    },
    coldStorage: { durationMs: overrides.durationMs ?? DAY_MS },
  })
  return {
    telemetry: { enabled: false },
    apiKeys: {
      groq: 'gsk-cold-test',
      nvidia: 'nvapi-cold-test',
      pollinations: 'pk-cold-test',
    },
    router,
  }
}

function createRuntimeForColdTest(config, { coldStoragePath = null } = {}) {
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  return new RouterRuntime({
    config,
    port: 0,
    logger: { level: 'error', error() {}, warn() {}, info() {}, debug() {} },
    persistConfig: false,
    tokenPath: join(tmpdir(), `fcm-cold-test-tokens-${id}.json`),
    paths: {
      coldStorage: coldStoragePath || join(tmpdir(), `fcm-cold-test-store-${id}.json`),
      history: join(tmpdir(), `fcm-cold-test-history-${id}.json`),
    },
  })
}

async function withColdRouter(config, fn, { coldStoragePath = null } = {}) {
  const runtime = createRuntimeForColdTest(config, { coldStoragePath })
  const server = createHttpServer((req, res) => void runtime.handleHttp(req, res))
  const port = await listenOnRandomPort(server)
  runtime.port = port
  runtime.server = server
  try {
    return await fn({ runtime, baseUrl: `http://127.0.0.1:${port}` })
  } finally {
    try { runtime.coldStorage.flush() } catch {}
    try { runtime.history.flush() } catch {}
    await closeServer(server)
    try { rmSync(runtime.coldStorage.path, { force: true }) } catch {}
    try { rmSync(runtime.history.path, { force: true }) } catch {}
    try { rmSync(runtime.tokenTracker.path, { force: true }) } catch {}
  }
}

function postChat(baseUrl, overrides = {}) {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'fcm',
      messages: [{ role: 'user', content: 'ping' }],
      ...overrides,
    }),
  })
}

// ─── 验收尺 1: 连败 3 次 / 额度类失败一次即入冷藏 ───────────────────────────

describe('cold storage: entry conditions (验收尺 1)', () => {
  it('enters cold storage on the 3rd consecutive failure and records reason + 24h expiry', async () => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }])
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          const key = `groq/${TEST_MODELS.groq}`
          for (let i = 1; i <= 3; i += 1) {
            const response = await postChat(baseUrl)
            await response.text()
            const entry = runtime.coldStorage.get(key)
            assert.equal(entry.consecutiveFailures, i)
            assert.equal(entry.state, i < 3 ? 'NORMAL' : 'COLD', `after ${i} failures`)
          }
          const entry = runtime.coldStorage.get(key)
          assert.ok(entry.coldReason, 'cold reason must be recorded')
          assert.equal(entry.coldUntil - entry.coldSince, DAY_MS, 'default cold duration is 24h')
          assert.equal(groq.requests.length, 3)
        })
      })
    })
  })

  it('enters cold storage after ONE quota-class failure (402 credit exhausted)', async () => {
    await withMockProvider(() => ({ status: 402, body: { error: { message: 'out of credits' } } }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }])
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          const response = await postChat(baseUrl)
          await response.text()
          const entry = runtime.coldStorage.get(`groq/${TEST_MODELS.groq}`)
          assert.equal(entry.state, 'COLD', 'quota failure must enter cold storage immediately')
          assert.equal(entry.consecutiveFailures, 1)
          assert.ok(entry.coldUntil > entry.coldSince)
        })
      })
    })
  })

  it('enters cold storage after ONE rate-limit failure (429 = service throttled)', async () => {
    await withMockProvider(() => ({ status: 429, headers: { 'retry-after': '30' }, body: { error: { message: 'rate limited' } } }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }])
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          const response = await postChat(baseUrl)
          await response.text()
          const entry = runtime.coldStorage.get(`groq/${TEST_MODELS.groq}`)
          assert.equal(entry.state, 'COLD', '429 must enter cold storage immediately')
        })
      })
    })
  })
})

// ─── 验收尺 2: 冷藏期间零请求（真实路由级） ────────────────────────────────

describe('cold storage: zero traffic while cold (验收尺 2)', () => {
  it('skips the cold seat in rotation and never sends it another request', async () => {
    let groqMode = 'fail'
    await withMockProvider(() => (groqMode === 'fail'
      ? { status: 503, body: { error: { message: 'down' } } }
      : { body: okBody('chatcmpl-groq-revived') }), async (groq) => {
      await withMockProvider(() => ({ body: okBody('chatcmpl-nvidia-ok') }), async (nvidia) => {
        await withSourceUrls({ groq: groq.url, nvidia: nvidia.url }, async () => {
          const config = buildColdTestConfig([
            { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
            { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
          ], { maxRetries: 2 })
          await withColdRouter(config, async ({ runtime, baseUrl }) => {
            const coldKey = `groq/${TEST_MODELS.groq}`
            for (let i = 0; i < 3; i += 1) {
              const response = await postChat(baseUrl)
              assert.equal(response.status, 200)
              await response.text()
            }
            assert.equal(runtime.coldStorage.get(coldKey).state, 'COLD')
            assert.equal(groq.requests.length, 3, 'three failing attempts happened before cold storage')

            for (let i = 0; i < 5; i += 1) {
              const response = await postChat(baseUrl)
              assert.equal(response.status, 200)
              await response.text()
              assert.equal(response.headers.get('x-fcm-v2-model'), `nvidia/${TEST_MODELS.nvidia}`)
            }
            assert.equal(groq.requests.length, 3, 'a cold seat must receive ZERO requests during rotation')

            // 📖 Pinned/pointed calls are no exception either.
            const pinned = await postChat(baseUrl, { model: `fcm:@groq/${TEST_MODELS.groq}` })
            assert.equal(pinned.status, 503)
            const pinnedPayload = await pinned.json()
            assert.equal(pinnedPayload.error?.code, 'cold_storage_active')
            assert.equal(groq.requests.length, 3, 'a pinned call to a cold seat must receive ZERO upstream requests')
            assert.ok(
              runtime.recentTraces.some((trace) => trace.skipped?.some((skip) => skip.reason === 'cold_storage')),
              'decision trace must record the cold_storage skip',
            )
          })
        })
      })
    })
  })
})

// ─── 验收尺 3: 全组冷藏 → 没有可用线路 + 到期信息 ──────────────────────────

describe('cold storage: whole-group cold (验收尺 3)', () => {
  it('answers no available route with every seat cold expiry in the error body', async () => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groq) => {
      await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (nvidia) => {
        await withSourceUrls({ groq: groq.url, nvidia: nvidia.url }, async () => {
          const config = buildColdTestConfig([
            { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
            { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
          ], { maxRetries: 2 })
          await withColdRouter(config, async ({ runtime, baseUrl }) => {
            for (let i = 0; i < 3; i += 1) {
              const response = await postChat(baseUrl)
              await response.text()
            }
            assert.equal(runtime.coldStorage.get(`groq/${TEST_MODELS.groq}`).state, 'COLD')
            assert.equal(runtime.coldStorage.get(`nvidia/${TEST_MODELS.nvidia}`).state, 'COLD')
            const groqHits = groq.requests.length
            const nvidiaHits = nvidia.requests.length

            const response = await postChat(baseUrl)
            assert.equal(response.status, 503)
            const payload = await response.json()
            assert.equal(payload.error?.code, 'all_models_unavailable')
            assert.match(payload.error?.message || '', /No available routes/i)
            assert.equal(payload.error?.cold_storage?.length, 2, 'error body must list every cold seat')
            for (const detail of payload.error.cold_storage) {
              assert.ok(detail.model)
              assert.ok(detail.cold_until, 'each cold seat must carry its unlock time')
              assert.ok(detail.reason, 'each cold seat must carry its reason')
            }
            assert.equal(groq.requests.length, groqHits, 'all-cold error must not touch groq')
            assert.equal(nvidia.requests.length, nvidiaHits, 'all-cold error must not touch nvidia')
          })
        })
      })
    })
  })

  it('Anthropic /v1/messages all-cold error body lists each seat unlock time', async () => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groq) => {
      await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (nvidia) => {
        await withSourceUrls({ groq: groq.url, nvidia: nvidia.url }, async () => {
          const config = buildColdTestConfig([
            { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
            { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
          ], { maxRetries: 2 })
          await withColdRouter(config, async ({ runtime, baseUrl }) => {
            for (let i = 0; i < 3; i += 1) {
              const response = await postChat(baseUrl)
              await response.text()
            }
            assert.equal(runtime.coldStorage.get(`groq/${TEST_MODELS.groq}`).state, 'COLD')
            assert.equal(runtime.coldStorage.get(`nvidia/${TEST_MODELS.nvidia}`).state, 'COLD')
            const groqHits = groq.requests.length
            const nvidiaHits = nvidia.requests.length

            const response = await fetch(`${baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: 'fcm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
            })
            assert.equal(response.status, 503)
            const payload = await response.json()
            assert.equal(payload.type, 'error')
            assert.match(payload.error?.message || '', /No available routes/i)
            assert.equal(payload.error?.cold_storage?.length, 2, 'Anthropic error body must list every cold seat')
            for (const detail of payload.error.cold_storage) {
              assert.ok(detail.model)
              assert.ok(detail.cold_until, 'each cold seat must carry its unlock time')
              assert.ok(detail.reason, 'each cold seat must carry its reason')
            }
            assert.equal(groq.requests.length, groqHits, 'all-cold error must not touch groq')
            assert.equal(nvidia.requests.length, nvidiaHits, 'all-cold error must not touch nvidia')
          })
        })
      })
    })
  })

  it('strict named-model group answers no_healthy_seat_for_model with cold expiry details', async () => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
        ], { maxRetries: 0 })
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          for (let i = 0; i < 3; i += 1) {
            const response = await postChat(baseUrl, { model: 'gpt-oss-120b' })
            await response.text()
          }
          const hits = groq.requests.length
          const response = await postChat(baseUrl, { model: 'gpt-oss-120b' })
          assert.equal(response.status, 503)
          const payload = await response.json()
          assert.equal(payload.error?.code, 'no_healthy_seat_for_model')
          assert.equal(payload.error?.cold_storage?.length, 1)
          assert.ok(payload.error.cold_storage[0].cold_until)
          assert.equal(groq.requests.length, hits, 'strict all-cold error must not touch the cold seat')
        })
      })
    })
  })
})

// ─── 验收尺 4: 到期自动归位，再连败 3 次再入 ───────────────────────────────

describe('cold storage: automatic return on expiry (验收尺 4)', () => {
  it('returns to normal when the deadline passes and re-enters after 3 more failures', async () => {
    let mode = 'fail'
    await withMockProvider(() => (mode === 'fail'
      ? { status: 503, body: { error: { message: 'down' } } }
      : { body: okBody('chatcmpl-revived') }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }])
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          let now = 1_000_000
          runtime.coldStorage.now = () => now
          const key = `groq/${TEST_MODELS.groq}`
          for (let i = 0; i < 3; i += 1) {
            const response = await postChat(baseUrl)
            await response.text()
          }
          const entry = runtime.coldStorage.get(key)
          assert.equal(entry.state, 'COLD')
          const until = entry.coldUntil

          // 📖 One millisecond before the deadline: still cold, zero traffic.
          now = until - 1
          mode = 'ok'
          let response = await postChat(baseUrl)
          assert.equal(response.status, 503)
          await response.text()
          assert.equal(groq.requests.length, 3, 'seat must stay cold until the deadline')

          // 📖 At the deadline: automatically normal again, real traffic resumes.
          now = until
          response = await postChat(baseUrl)
          assert.equal(response.status, 200)
          assert.equal((await response.json()).id, 'chatcmpl-revived')
          assert.equal(runtime.coldStorage.get(key).state, 'NORMAL')
          assert.equal(groq.requests.length, 4, 'the revived seat must serve again')

          // 📖 3 more consecutive failures re-enter cold storage.
          mode = 'fail'
          for (let i = 0; i < 3; i += 1) {
            response = await postChat(baseUrl)
            await response.text()
          }
          assert.equal(runtime.coldStorage.get(key).state, 'COLD', 'a new 3-failure streak re-enters cold storage')
          assert.equal(runtime.coldStorage.get(key).coldUntil - now, DAY_MS)
        })
      })
    })
  })
  it('clears an authError recorded during cold storage at expiry so the next call is routed immediately', async () => {
    let mode = 'fail'
    await withMockProvider(() => {
      if (mode === 'fail') return { status: 503, body: { error: { message: 'down' } } }
      if (mode === 'auth') return { status: 401, body: { error: { message: 'bad key' } } }
      return { body: okBody('chatcmpl-auth-revived') }
    }, async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }])
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          let now = 2_000_000
          runtime.coldStorage.now = () => now
          const key = `groq/${TEST_MODELS.groq}`
          for (let i = 0; i < 3; i += 1) {
            const response = await postChat(baseUrl)
            await response.text()
          }
          const entry = runtime.coldStorage.get(key)
          assert.equal(entry.state, 'COLD')
          const until = entry.coldUntil
          assert.equal(groq.requests.length, 3)

          // 📖 冷藏期内探活拿到 401：authError 伴随态写入账本。
          mode = 'auth'
          await runtime.probeCandidate({ provider: 'groq', model: TEST_MODELS.groq })
          assert.equal(runtime.coldStorage.get(key).authError, true, 'probe 401 during cold records authError')
          assert.equal(runtime.coldStorage.get(key).state, 'COLD')
          assert.equal(runtime.getModelHealth()[0].state, 'AUTH_ERROR')
          const hitsWhileCold = groq.requests.length
          assert.equal(hitsWhileCold, 4)

          // 📖 到期：无需探活先成功，下一发调用即刻被路由到该席。
          now = until
          mode = 'ok'
          const response = await postChat(baseUrl)
          assert.equal(response.status, 200, 'cold expiry must clear the authError companion state')
          assert.equal((await response.json()).id, 'chatcmpl-auth-revived')
          assert.equal(runtime.coldStorage.get(key).state, 'NORMAL')
          assert.equal(runtime.coldStorage.get(key).authError, false, 'expiry clears authError')
          assert.equal(runtime.getModelHealth()[0].state, 'NORMAL', 'panel health must return to NORMAL at expiry')
          assert.equal(runtime.getRoutingCandidates(runtime.getSet()).length, 1, 'expired seat must be routable')
          assert.equal(groq.requests.length, hitsWhileCold + 1, 'the next call after expiry hits the seat exactly once')
        })
      })
    })
  })
  it('returns a quota-cold seat to normal at its deadline even if its Retry-After pause was longer', async () => {
    let mode = 'quota'
    await withMockProvider(() => (mode === 'quota'
      ? { status: 429, headers: { 'retry-after': '900' }, body: { error: { message: 'rate limited' } } }
      : { body: okBody('chatcmpl-quota-revived') }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }], { durationMs: 2000 })
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          let now = 5_000_000
          runtime.coldStorage.now = () => now
          const key = `groq/${TEST_MODELS.groq}`
          let response = await postChat(baseUrl)
          await response.text()
          const entry = runtime.coldStorage.get(key)
          assert.equal(entry.state, 'COLD')
          assert.ok(runtime.quotaPauses.get(key), 'quota pause bookkeeping still exists')

          now = entry.coldUntil
          mode = 'ok'
          response = await postChat(baseUrl)
          assert.equal(response.status, 200, 'cold expiry must be unconditional')
          assert.equal((await response.json()).id, 'chatcmpl-quota-revived')
          assert.equal(runtime.coldStorage.get(key).state, 'NORMAL')
          assert.equal(runtime.quotaPauses.get(key), undefined, 'expired cold storage clears its stale quota pause')
        })
      })
    })
  })
})

// ─── 验收尺 5: 全局配置与按组覆盖真实生效 ──────────────────────────────────

describe('cold storage: duration config at route level (验收尺 5)', () => {
  it('uses the per-group override when present', async () => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }], {
          durationMs: 60_000,
          coldStorageDurationMs: 2000,
        })
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          for (let i = 0; i < 3; i += 1) {
            const response = await postChat(baseUrl)
            await response.text()
          }
          const entry = runtime.coldStorage.get(`groq/${TEST_MODELS.groq}`)
          assert.equal(entry.state, 'COLD')
          assert.equal(entry.coldUntil - entry.coldSince, 2000, 'per-group override must win over global')
        })
      })
    })
  })

  it('falls back to the global duration when the per-group value is illegal', async () => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groq) => {
      await withSourceUrls({ groq: groq.url }, async () => {
        const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }], {
          durationMs: 5000,
          coldStorageDurationMs: 'not-a-number',
        })
        await withColdRouter(config, async ({ runtime, baseUrl }) => {
          for (let i = 0; i < 3; i += 1) {
            const response = await postChat(baseUrl)
            await response.text()
          }
          const entry = runtime.coldStorage.get(`groq/${TEST_MODELS.groq}`)
          assert.equal(entry.state, 'COLD')
          assert.equal(entry.coldUntil - entry.coldSince, 5000, 'illegal group value must fall back to global')
        })
      })
    })
  })
})

// ─── 验收尺 6: 运行时重启后账本不丢 ────────────────────────────────────────

describe('cold storage: runtime persistence (验收尺 6)', () => {
  it('restores state and expiry from disk after a daemon restart', async () => {
    const path = join(tmpdir(), `fcm-cold-runtime-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
    const config = buildColdTestConfig([{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }], { durationMs: 9000 })
    const key = `groq/${TEST_MODELS.groq}`
    try {
      const runtimeA = createRuntimeForColdTest(config, { coldStoragePath: path })
      const verdict = classifyFailure({ status: 503 })
      for (let i = 0; i < 3; i += 1) {
        runtimeA.applyFailureVerdict(key, verdict, { detail: 'HTTP 503', statusCode: 503 })
      }
      const before = runtimeA.coldStorage.get(key)
      assert.equal(before.state, 'COLD')
      runtimeA.coldStorage.flush()

      const runtimeB = createRuntimeForColdTest(config, { coldStoragePath: path })
      const after = runtimeB.coldStorage.get(key)
      assert.ok(after, 'cold entry must survive a daemon restart')
      assert.equal(after.state, 'COLD')
      assert.equal(after.coldUntil, before.coldUntil, 'expiry timestamp must be unchanged')
      assert.equal(after.coldSince, before.coldSince)
      assert.equal(after.coldReason, before.coldReason)
    } finally {
      rmSync(path, { force: true })
    }
  })
})

// ─── 验收尺 7: Web 面板接线 ────────────────────────────────────────────────

describe('cold storage: web panel wiring (验收尺 7)', () => {
  it('renders cold reason + unlock time in both web router views and i18n', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const v2 = readFileSync(join(root, 'web/src/components/router/RouterV2View.jsx'), 'utf8')
    const v1 = readFileSync(join(root, 'web/src/components/router/RouterView.jsx'), 'utf8')
    assert.ok(v2.includes('router.cold.detail'), 'RouterV2View must render the cold detail label')
    assert.ok(v2.includes('cold_reason') && v2.includes('cold_until'), 'RouterV2View must read cold reason/expiry')
    assert.ok(v2.includes('displayRows'), 'RouterV2View must list cold seats that left routingOrder')
    assert.ok(v1.includes('router.cold.detail'), 'RouterView badge must render the cold detail label')
    assert.ok(v1.includes('coldStorageEntries'), 'RouterView must read the cold-storage ledger entries')
    const zh = readFileSync(join(root, 'src/core/i18n/locales/zh-CN.js'), 'utf8')
    const en = readFileSync(join(root, 'src/core/i18n/locales/en.js'), 'utf8')
    assert.ok(zh.includes('冷藏中 · {reason} · {until} 解卡'))
    assert.ok(zh.includes("'router.cold.normal': '正常'"))
    assert.ok(en.includes('Cold storage · {reason} · unlocks {until}'))
  })
})
