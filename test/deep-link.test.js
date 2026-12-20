/**
 * @file test/deep-link.test.js
 * @description Behavior matrix for the gateway-panel deep-link 404 fix
 * (design: fcm-fork-评审/深链修复设计-v3.md §1.5 判定表 + §5.4 验收用例).
 *
 * 📖 The static branch must sit AFTER every API/pass-through route and behave as:
 *   real file → serve · reserved prefix → JSON 404 · missing resource namespace → 404
 *   · missing extname'd segment → 404 JSON · anything else (any depth) → SPA index 200.
 *
 * 📖 Run with: node --test test/deep-link.test.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeRouterConfig, normalizeRouterSetName, DEFAULT_ROUTER_SETTINGS } from '../src/core/config.js'
import { createRouterRuntimeForTest, serveWebStaticFile, WEB_DIST_DIR } from '../src/core/router-daemon.js'
import { normalizeCustomProvidersSection } from '../src/core/utils.js'
import { applyCustomProviders, deriveCustomEnvVarName } from '../src/core/custom-providers.js'
import { ENV_VAR_NAMES } from '../src/core/provider-metadata.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ─── Test-server helpers (mirror test/test.js local helpers) ──────────────────

function buildRouterTestConfig(models, overrides = {}) {
  const router = normalizeRouterConfig({
    ...DEFAULT_ROUTER_SETTINGS,
    enabled: true,
    onboardingSeen: true,
    activeSet: 'test-set',
    sets: {
      'test-set': {
        name: 'test-set',
        created: '2026-04-23T00:00:00.000Z',
        models,
        familyFailover: overrides.familyFailover,
      },
    },
    failover: {
      ...DEFAULT_ROUTER_SETTINGS.failover,
      maxRetries: overrides.maxRetries ?? models.length,
      requestTimeoutMs: overrides.requestTimeoutMs ?? 1000,
      streamStallTimeoutMs: overrides.streamStallTimeoutMs ?? 200,
    },
    circuitBreaker: {
      ...DEFAULT_ROUTER_SETTINGS.circuitBreaker,
      failureThreshold: 1,
    },
  })
  return {
    telemetry: { enabled: false },
    apiKeys: { groq: 'gsk-router-test', nvidia: 'nvapi-router-test' },
    router,
  }
}

function listenOnRandomPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : 0)
    })
  })
}

function closeRouterTestServer(server) {
  return new Promise((resolve) => { server.close(() => resolve()) })
}

async function withRouterTestServer(config, fn) {
  const tokenPath = join(tmpdir(), `fcm-deeplink-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  const runtime = createRouterRuntimeForTest({
    config,
    tokenPath,
    logger: { level: 'error', error() {}, warn() {}, info() {}, debug() {} },
  })
  const server = createHttpServer((req, res) => void runtime.handleHttp(req, res))
  const port = await listenOnRandomPort(server)
  runtime.port = port
  runtime.server = server
  try {
    return await fn({ runtime, port, baseUrl: `http://127.0.0.1:${port}` })
  } finally {
    try { runtime.tokenTracker.flush({ force: true }) } catch {}
    await closeRouterTestServer(server)
    rmSync(tokenPath, { force: true })
  }
}

// ─── Static fixtures from the real web/dist build ─────────────────────────────

function distAsset(file) {
  return join(WEB_DIST_DIR, file)
}

function firstDistAsset(ext) {
  const assets = readdirSync(join(WEB_DIST_DIR, 'assets'))
  const name = assets.find((f) => f.endsWith(ext))
  assert.ok(name, `web/dist/assets must contain a ${ext} file for the test`)
  return `assets/${name}`
}

async function get(baseUrl, path, { method = 'GET' } = {}) {
  return fetch(`${baseUrl}${path}`, { method, redirect: 'manual' })
}

// 📖 Raw-path request: fetch/undici (like browsers) normalize %2e%2e dot
// segments in the URL before sending, so the raw traversal form can only be
// exercised with a hand-written request target.
function rawRequest(port, rawTarget, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: rawTarget, method }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 §1.5 row 1-2: view slugs + arbitrary depth → 200 index.html
// ═══════════════════════════════════════════════════════════════════════════════

describe('deep link: view slugs and arbitrary depth serve the SPA', () => {
  const VIEW_SLUGS = ['dashboard', 'settings', 'analytics', 'recommend', 'router', 'router-v2',
    'help', 'changelog', 'playground', 'install-endpoints', 'installed-models']

  for (const slug of VIEW_SLUGS) {
    it(`GET /${slug} → 200 index.html`, async () => {
      const config = buildRouterTestConfig([])
      await withRouterTestServer(config, async ({ baseUrl }) => {
        const response = await get(baseUrl, `/${slug}`)
        assert.equal(response.status, 200)
        assert.ok((response.headers.get('content-type') || '').includes('text/html'))
        const body = await response.text()
        assert.ok(body.includes('<!DOCTYPE html') || body.includes('<html'))
        assert.equal(response.headers.get('cache-control'), 'no-cache')
      })
    })

    it(`GET /${slug}?view=x&tier=S+ → 200 index.html (query string kept)`, async () => {
      const config = buildRouterTestConfig([])
      await withRouterTestServer(config, async ({ baseUrl }) => {
        const response = await get(baseUrl, `/${slug}?view=${slug}&tier=S%2B`)
        assert.equal(response.status, 200)
        assert.ok((response.headers.get('content-type') || '').includes('text/html'))
      })
    })
  }

  it('GET /settings/ (trailing slash) → 200 index.html', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/settings/')
      assert.equal(response.status, 200)
      assert.ok((response.headers.get('content-type') || '').includes('text/html'))
    })
  })

  it('GET /router-v2/sub/deep and /a/b/c → 200 index.html', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const p of ['/router-v2/sub/deep', '/a/b/c']) {
        const response = await get(baseUrl, p)
        assert.equal(response.status, 200, p)
        assert.ok((response.headers.get('content-type') || '').includes('text/html'), p)
      }
    })
  })

  it('literal / empty-extension paths → 200 index.html (§1.5 row 3)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const p of ['/a.b/c', '/.hidden', '/settings%2F', '/..%2f..%2fetc/passwd']) {
        const response = await get(baseUrl, p)
        assert.equal(response.status, 200, p)
        assert.ok((response.headers.get('content-type') || '').includes('text/html'), p)
        const body = await response.text()
        assert.ok(!body.startsWith('root:'), `${p} must not leak file contents`)
      }
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 §1.5 row 4: missing assets / extname'd paths → 404 JSON
// ═══════════════════════════════════════════════════════════════════════════════

describe('deep link: missing resources return JSON 404, never index.html', () => {
  for (const p of ['/a.b', '/a.b/', '/foo.', '/missing.js', '/missing.css', '/missing.png',
    '/missing.woff2', '/assets/deadbeef', '/favicons/deadbeef', '/.vite/manifest.json']) {
    it(`GET ${p} → 404 JSON`, async () => {
      const config = buildRouterTestConfig([])
      await withRouterTestServer(config, async ({ baseUrl }) => {
        const response = await get(baseUrl, p)
        assert.equal(response.status, 404, p)
        assert.ok((response.headers.get('content-type') || '').includes('application/json'), p)
        const body = await response.json()
        assert.ok(body.error || body.message, `${p} body should be a JSON error payload`)
      })
    })
  }

  it('GET /favicon.ICO → 404 (case-sensitive filesystem)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/favicon.ICO')
      assert.equal(response.status, 404)
    })
  })

  it('GET /%2e%2e/%2e%2e/etc/passwd → 403 traversal guard (raw request target)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ port }) => {
      const response = await rawRequest(port, '/%2e%2e/%2e%2e/etc/passwd')
      assert.equal(response.status, 403)
      assert.ok(!response.body.startsWith('root:'), 'must not leak /etc/passwd contents')
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 §1.5 row 6: real files served with correct MIME + cache policy
// ═══════════════════════════════════════════════════════════════════════════════

describe('deep link: real dist files served with correct types and cache', () => {
  it('serves hashed /assets files immutable', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const jsAsset = firstDistAsset('.js')
      const cssAsset = firstDistAsset('.css')
      for (const [asset, expectedType] of [[jsAsset, 'javascript'], [cssAsset, 'text/css']]) {
        const response = await get(baseUrl, `/${asset}`)
        assert.equal(response.status, 200, asset)
        assert.ok((response.headers.get('content-type') || '').includes(expectedType), asset)
        assert.ok((response.headers.get('cache-control') || '').includes('immutable'), asset)
        const expected = readFileSync(distAsset(asset))
        const body = Buffer.from(await response.arrayBuffer())
        assert.ok(body.equals(expected), `${asset} body must match dist file`)
      }
    })
  })

  it('serves /favicons/site.webmanifest as application/manifest+json with short cache', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/favicons/site.webmanifest')
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'application/manifest+json')
      assert.ok((response.headers.get('cache-control') || '').includes('max-age=3600'))
      assert.ok(!(response.headers.get('cache-control') || '').includes('immutable'))
    })
  })

  it('serves /favicons/browserconfig.xml as application/xml with short cache', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/favicons/browserconfig.xml')
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'application/xml')
      assert.ok((response.headers.get('cache-control') || '').includes('max-age=3600'))
    })
  })

  it('serves /favicon.ico and /favicons/*.png as images', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const ico = await get(baseUrl, '/favicon.ico')
      assert.equal(ico.status, 200)
      assert.equal(ico.headers.get('content-type'), 'image/x-icon')
      const png = await get(baseUrl, '/favicons/favicon-32x32.png')
      assert.equal(png.status, 200)
      assert.equal(png.headers.get('content-type'), 'image/png')
    })
  })

  it('directory without index.html → 404 (/assets)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/assets')
      assert.equal(response.status, 404)
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 §1.5 row 8: HEAD
// ═══════════════════════════════════════════════════════════════════════════════

describe('deep link: HEAD requests', () => {
  it('HEAD /router-v2 → 200 with empty body', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/router-v2', { method: 'HEAD' })
      assert.equal(response.status, 200)
      const body = await response.text()
      assert.equal(body, '')
    })
  })

  it('HEAD /assets/<hashed>.js → 200 with empty body', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, `/${firstDistAsset('.js')}`, { method: 'HEAD' })
      assert.equal(response.status, 200)
      assert.equal(await response.text(), '')
    })
  })

  it('HEAD /missing.js → 404', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/missing.js', { method: 'HEAD' })
      assert.equal(response.status, 404)
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 §1.5 rows 5-7: API face must be untouched (review B1 regression guard)
// ═══════════════════════════════════════════════════════════════════════════════

describe('deep link: reserved API prefixes keep their semantics', () => {
  it('GET /v1/messages and /v1/chat/completions stay 405', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      assert.equal((await get(baseUrl, '/v1/messages')).status, 405)
      assert.equal((await get(baseUrl, '/v1/chat/completions')).status, 405)
      assert.equal((await get(baseUrl, '/v1/sets/test-set/chat/completions')).status, 405)
    })
  })

  it('GET /api/router-v2/status|stats|history|traces stay 200 JSON', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const p of ['/api/router-v2/status', '/api/router-v2/stats', '/api/router-v2/history', '/api/router-v2/traces']) {
        const response = await get(baseUrl, p)
        assert.equal(response.status, 200, p)
        assert.ok((response.headers.get('content-type') || '').includes('application/json'), p)
      }
    })
  })

  it('GET /api/router-v2/events stays text/event-stream', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const controller = new AbortController()
      const response = await fetch(`${baseUrl}/api/router-v2/events`, { signal: controller.signal })
      assert.equal(response.status, 200)
      assert.ok((response.headers.get('content-type') || '').includes('text/event-stream'))
      controller.abort()
    })
  })

  it('GET /api/unknown and /v1/unknown stay 404 JSON (never SPA)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const p of ['/api/unknown', '/v1/unknown', '/api/unknown/deep', '/daemon/unknown']) {
        const response = await get(baseUrl, p)
        assert.equal(response.status, 404, p)
        assert.ok((response.headers.get('content-type') || '').includes('application/json'), p)
      }
    })
  })

  it('GET /v1beta/unknown and /upload/unknown stay on the passthrough (never SPA HTML)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const p of ['/v1beta/unknown', '/upload/unknown']) {
        const response = await get(baseUrl, p)
        assert.ok((response.headers.get('content-type') || '').includes('application/json'), `${p} must not serve the SPA`)
        const body = await response.text()
        assert.ok(!body.includes('<html'), `${p} must not serve index.html`)
      }
    })
  })

  it('GET /health /stats /sets stay JSON API responses', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      assert.equal((await get(baseUrl, '/health')).status, 200)
      const stats = await get(baseUrl, '/stats')
      assert.equal(stats.status, 200)
      assert.ok((stats.headers.get('content-type') || '').includes('application/json'))
      const sets = await get(baseUrl, '/sets')
      assert.equal(sets.status, 200)
      assert.ok((sets.headers.get('content-type') || '').includes('application/json'))
    })
  })

  it('POST to an unknown path stays 404 JSON (only GET/HEAD fall back to SPA)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await get(baseUrl, '/some-page', { method: 'POST' })
      assert.equal(response.status, 404)
      assert.ok((response.headers.get('content-type') || '').includes('application/json'))
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 §1.3: serveWebStaticFile tightened — exists→serve, missing→404 (no SPA fallback)
// ═══════════════════════════════════════════════════════════════════════════════

function captureResponse() {
  const headers = {}
  let body = null
  let statusCode = null
  const res = {
    writeHead(code, hdrs) { statusCode = code; Object.assign(headers, hdrs) },
    end(chunk) { body = chunk === undefined ? null : chunk },
  }
  return { res, result: () => ({ statusCode, headers, body }) }
}

describe('serveWebStaticFile tightened semantics', () => {
  it('serves an existing dist file', () => {
    const asset = join(WEB_DIST_DIR, 'index.html')
    const { res, result } = captureResponse()
    serveWebStaticFile(res, '/index.html', 'req-test')
    const out = result()
    assert.equal(out.statusCode, 200)
    assert.ok(String(out.body).includes('DOCTYPE') || String(out.body).includes('html'))
  })

  it('returns JSON 404 for a missing file (no SPA fallback)', () => {
    const { res, result } = captureResponse()
    serveWebStaticFile(res, '/missing.js', 'req-test')
    const out = result()
    assert.equal(out.statusCode, 404)
    assert.ok((out.headers['Content-Type'] || '').includes('application/json'))
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 §5.2/§5.4: Chinese set names + Chinese custom-provider keys
// ═══════════════════════════════════════════════════════════════════════════════

describe('Chinese router set names (design §5)', () => {
  it('normalizeRouterConfig keeps Chinese set names and folds whitespace only', () => {
    const router = normalizeRouterConfig({
      activeSet: '稳定免费',
      sets: {
        '稳定免费': { name: '稳定免费', models: [{ provider: 'groq', model: 'openai/gpt-oss-120b' }] },
        '稳 定': { name: '稳 定', models: [] },
      },
    })
    assert.ok(router.sets['稳定免费'], 'Chinese set name must survive normalization')
    assert.equal(router.activeSet, '稳定免费')
    assert.ok(router.sets['稳-定'], 'internal whitespace folds to a dash')
    assert.equal(router.sets['稳定免费'].models[0].provider, 'groq')
  })

  it('normalizeRouterSetModels keeps Chinese provider references (trim only)', () => {
    const router = normalizeRouterConfig({
      activeSet: '默认',
      sets: {
        '默认': { name: '默认', models: [{ provider: '工作助手', model: 'glm-5.3-flash' }] },
      },
    })
    const models = router.sets['默认'].models
    assert.equal(models.length, 1, 'model row with a Chinese provider key must not be dropped')
    assert.equal(models[0].provider, '工作助手')
    assert.equal(models[0].model, 'glm-5.3-flash')
  })

  it('POST /sets creates a Chinese-named group and it is addressable via encoded URL (§5.4 #1/#3)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const created = await fetch(`${baseUrl}/sets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '稳定免费',
          models: [{ provider: 'groq', model: 'openai/gpt-oss-120b' }],
        }),
      })
      assert.equal(created.status, 201)
      const createdBody = await created.json()
      assert.ok(createdBody.router?.sets?.['稳定免费'], 'POST /sets response must carry the Chinese-named group')

      const listed = await get(baseUrl, '/sets')
      const listedBody = await listed.json()
      assert.ok(listedBody.sets['稳定免费'], 'GET /sets must show the Chinese-named group')

      const encoded = encodeURIComponent('稳定免费')
      const modelsResp = await get(baseUrl, `/sets/${encoded}/models`)
      assert.equal(modelsResp.status, 200)
      const modelsBody = await modelsResp.json()
      assert.deepEqual(modelsBody.set.models.map((m) => `${m.provider}/${m.model}`), ['groq/openai/gpt-oss-120b'])

      const added = await fetch(`${baseUrl}/sets/${encoded}/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'nvidia', model: 'test-model' }),
      })
      assert.equal(added.status, 201)
    })
  })

  it('empty or whitespace-only set names are still rejected (§5.4 #6)', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const name of ['', '   ']) {
        const response = await fetch(`${baseUrl}/sets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, models: [] }),
        })
        assert.equal(response.status, 400, `name=${JSON.stringify(name)}`)
      }
    })
  })
})

describe('Chinese custom provider keys (design §5.2)', () => {
  const validDef = { url: 'https://api.example.test/v1/chat/completions', models: [['glm-5.3-flash']] }

  it('accepts a Unicode provider key (§5.4 #4)', () => {
    const out = normalizeCustomProvidersSection({ '工作助手': validDef })
    assert.deepEqual(Object.keys(out), ['工作助手'])
    assert.equal(out['工作助手'].name, '工作助手')
  })

  it('still accepts existing ASCII keys unchanged (§5.4 #8)', () => {
    const out = normalizeCustomProvidersSection({ 'wb-cn': validDef, 'stable-free': validDef })
    assert.deepEqual(Object.keys(out).sort(), ['stable-free', 'wb-cn'])
  })

  it('rejects keys containing whitespace or slash (§5.4 #6)', () => {
    const out = normalizeCustomProvidersSection({
      'has space': validDef,
      'a/b': validDef,
      'tab\tkey': validDef,
      '工作助手': validDef,
    })
    assert.deepEqual(Object.keys(out), ['工作助手'])
  })
})
// ═══════════════════════════════════════════════════════════════════════════════
// 📖 B1: real routed calls with Chinese provider keys / Chinese model ids.
// 📖 Review v2 §B1: config-level tests could not catch the invalid-header 502 —
// 📖 every case below boots the real handleHttp against a local mock upstream.
// ═══════════════════════════════════════════════════════════════════════════════

async function readRequestBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function withMockUpstream(responder, fn) {
  // 📖 Minimal OpenAI-compatible fake upstream (mirrors test.js withMockProvider).
  const requests = []
  const server = createHttpServer(async (req, res) => {
    const bodyText = await readRequestBody(req)
    let body = null
    try { body = bodyText ? JSON.parse(bodyText) : null } catch { body = null }
    const request = { method: req.method, url: req.url, headers: req.headers, bodyText, body }
    requests.push(request)
    const response = await responder(request, res)
    if (!response || res.writableEnded || res.destroyed) return
    res.writeHead(response.status ?? 200, response.headers ?? { 'content-type': 'application/json' })
    if (Array.isArray(response.chunks)) {
      for (const chunk of response.chunks) res.write(chunk)
      res.end()
      return
    }
    res.end(response.rawBody ?? JSON.stringify(response.body ?? {
      id: 'chatcmpl-cn',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    }))
  })
  const port = await listenOnRandomPort(server)
  try {
    return await fn({ requests, url: `http://127.0.0.1:${port}/v1/chat/completions`, port })
  } finally {
    await closeRouterTestServer(server)
  }
}

// 📖 applyCustomProviders mutates the shared catalog; undo it unconditionally so
// the wave never leaks into other tests in this file.
async function withCustomProvidersApplied(customProviders, fn) {
  applyCustomProviders({ customProviders })
  try {
    return await fn()
  } finally {
    applyCustomProviders({})
  }
}

function buildCustomProviderRouterConfig(setName, models) {
  return normalizeRouterConfig({
    ...DEFAULT_ROUTER_SETTINGS,
    enabled: true,
    onboardingSeen: true,
    activeSet: setName,
    sets: { [setName]: { name: setName, created: '2026-04-23T00:00:00.000Z', models } },
    failover: { ...DEFAULT_ROUTER_SETTINGS.failover, maxRetries: models.length, requestTimeoutMs: 1000, streamStallTimeoutMs: 200 },
    circuitBreaker: { ...DEFAULT_ROUTER_SETTINGS.circuitBreaker, failureThreshold: 1 },
  })
}

function buildCustomProviderTestConfig(router, customProviders) {
  return {
    telemetry: { enabled: false },
    apiKeys: { groq: 'gsk-router-test' },
    customProviders,
    router,
  }
}

function assertPrintableAsciiHeader(response, name) {
  const value = response.headers.get(name)
  assert.ok(value, `${name} must be present on the response`)
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    assert.ok(code >= 32 && code <= 126, `${name} value must be latin-1 printable, got ${JSON.stringify(ch)} in ${JSON.stringify(value)}`)
  }
  return value
}

describe('B1: Chinese provider keys / model ids route end-to-end (real calls)', () => {
  const cnProviderDef = (url) => ({ url, apiKey: 'sk-cn-test', models: [['m-cn', 'M CN', 'B', '-', '128k']] })
  const cnModelDef = (url) => ({ url, apiKey: 'sk-cn-test', models: [['模型一', '模型一', 'B', '-', '128k']] })

  it('pinned Chinese provider key → OpenAI non-stream 200 with latin-1-safe decision headers', async () => {
    await withMockUpstream(() => ({}), async (mock) => {
      await withCustomProvidersApplied({ '工作助手': cnProviderDef(mock.url) }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('test-set', [{ provider: '工作助手', model: 'm-cn', priority: 1 }]),
          { '工作助手': cnProviderDef(mock.url) },
        )
        return withRouterTestServer(config, async ({ baseUrl }) => {
          const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fcm:@工作助手/m-cn', messages: [{ role: 'user', content: 'hi' }] }),
          })
          const text = await response.text()
          assert.equal(response.status, 200, `expected 200, got ${response.status}: ${text}`)
          const payload = JSON.parse(text)
          assert.equal(payload.id, 'chatcmpl-cn')
          const modelHeader = assertPrintableAsciiHeader(response, 'x-fcm-router-model')
          assert.equal(decodeURIComponent(modelHeader), '工作助手/m-cn')
          assertPrintableAsciiHeader(response, 'x-fcm-v2-model')
          assertPrintableAsciiHeader(response, 'x-fcm-v2-decision')
          assert.equal(mock.requests.length, 1, 'the call must reach the real mock upstream')
        })
      })
    })
  })

  it('Chinese model id via group → OpenAI stream 200 SSE with latin-1-safe decision headers', async () => {
    await withMockUpstream(() => ({
      headers: { 'content-type': 'text/event-stream' },
      chunks: ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'],
    }), async (mock) => {
      await withCustomProvidersApplied({ 'cnmodel-prov': cnModelDef(mock.url) }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('中文模型组', [{ provider: 'cnmodel-prov', model: '模型一', priority: 1 }]),
          { 'cnmodel-prov': cnModelDef(mock.url) },
        )
        return withRouterTestServer(config, async ({ baseUrl }) => {
          const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fcm:中文模型组', messages: [{ role: 'user', content: 'hi' }], stream: true }),
          })
          assert.equal(response.status, 200, `expected 200, got ${response.status}`)
          assert.ok((response.headers.get('content-type') || '').includes('text/event-stream'))
          const text = await response.text()
          assert.match(text, /"ok"/)
          const modelHeader = assertPrintableAsciiHeader(response, 'x-fcm-router-model')
          assert.equal(decodeURIComponent(modelHeader), 'cnmodel-prov/模型一')
          assertPrintableAsciiHeader(response, 'x-fcm-v2-decision')
          assert.equal(mock.requests.length, 1)
        })
      })
    })
  })

  it('pinned Chinese provider key → Anthropic /v1/messages non-stream 200 with safe headers', async () => {
    await withMockUpstream(() => ({}), async (mock) => {
      await withCustomProvidersApplied({ '工作助手': cnProviderDef(mock.url) }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('test-set', [{ provider: '工作助手', model: 'm-cn', priority: 1 }]),
          { '工作助手': cnProviderDef(mock.url) },
        )
        return withRouterTestServer(config, async ({ baseUrl }) => {
          const response = await fetch(`${baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'fcm:@工作助手/m-cn',
              max_tokens: 16,
              messages: [{ role: 'user', content: 'hi' }],
            }),
          })
          const text = await response.text()
          assert.equal(response.status, 200, `expected 200, got ${response.status}: ${text}`)
          assert.match(text, /"ok"/)
          const modelHeader = assertPrintableAsciiHeader(response, 'x-fcm-router-model')
          assert.equal(decodeURIComponent(modelHeader), '工作助手/m-cn')
          assertPrintableAsciiHeader(response, 'x-fcm-v2-decision')
          assert.equal(mock.requests.length, 1)
        })
      })
    })
  })

  it('Chinese model id via group → Anthropic /v1/messages stream 200 with safe headers', async () => {
    await withMockUpstream(() => ({
      headers: { 'content-type': 'text/event-stream' },
      chunks: ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'],
    }), async (mock) => {
      await withCustomProvidersApplied({ 'cnmodel-prov': cnModelDef(mock.url) }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('中文模型组', [{ provider: 'cnmodel-prov', model: '模型一', priority: 1 }]),
          { 'cnmodel-prov': cnModelDef(mock.url) },
        )
        return withRouterTestServer(config, async ({ baseUrl }) => {
          const response = await fetch(`${baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'fcm:中文模型组',
              max_tokens: 16,
              stream: true,
              messages: [{ role: 'user', content: 'hi' }],
            }),
          })
          assert.equal(response.status, 200, `expected 200, got ${response.status}`)
          assert.ok((response.headers.get('content-type') || '').includes('text/event-stream'))
          const text = await response.text()
          assert.match(text, /text_delta/)
          assert.match(text, /"ok"/)
          const modelHeader = assertPrintableAsciiHeader(response, 'x-fcm-router-model')
          assert.equal(decodeURIComponent(modelHeader), 'cnmodel-prov/模型一')
          assertPrintableAsciiHeader(response, 'x-fcm-v2-decision')
          assert.equal(mock.requests.length, 1)
        })
      })
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 B2: stat error classification — a middle segment that is a REAL file
// 📖 (ENOTDIR) or a segment over NAME_MAX (ENAMETOOLONG) must follow the §1.5
// 📖 decision table (200 SPA / 404 JSON), never 500.
// ═══════════════════════════════════════════════════════════════════════════════

describe('B2: stat errors (ENOTDIR / ENAMETOOLONG) follow the decision table, never 500', () => {
  it('paths under a real file and over-long single segments → 200 index.html', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const p of ['/index.html/foo', '/index.html/foo/bar', '/favicon.ico/x', `/${'a'.repeat(300)}`]) {
        const response = await get(baseUrl, p)
        assert.equal(response.status, 200, `${p} must serve the SPA, got ${response.status}`)
        assert.ok((response.headers.get('content-type') || '').includes('text/html'), p)
        assert.equal(response.headers.get('cache-control'), 'no-cache', p)
      }
    })
  })

  it('real file as middle segment inside resource namespaces → 404 JSON', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const p of [`/assets/${firstDistAsset('.js')}/foo`, '/favicons/site.webmanifest/deep/x']) {
        const response = await get(baseUrl, p)
        assert.equal(response.status, 404, `${p} must be a JSON 404, got ${response.status}`)
        assert.ok((response.headers.get('content-type') || '').includes('application/json'), p)
      }
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F1: custom-provider probes must not force thinking:disabled (wb-global red
// 📖 dot): a strict upstream that 400s the optional thinking field would leave
// 📖 the probe window at uptime 0 while real calls succeed.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F1: custom provider probes do not force thinking:disabled', () => {
  it('probe against a thinking-rejecting upstream turns green and omits the field', async () => {
    await withMockUpstream((request) => {
      if (request.body && request.body.thinking !== undefined) {
        return { status: 400, body: { error: { message: 'thinking is not supported here' } } }
      }
      return { body: { id: 'probe-ok', choices: [{ message: { role: 'assistant', content: 'ok' } }] } }
    }, async (mock) => {
      await withCustomProvidersApplied({ 'wb-global': { url: mock.url, apiKey: 'sk-wb-test', models: [['m1', 'M1', 'B', '-', '128k']] } }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('test-set', [{ provider: 'wb-global', model: 'm1', priority: 1 }]),
          { 'wb-global': { url: mock.url, apiKey: 'sk-wb-test', models: [['m1', 'M1', 'B', '-', '128k']] } },
        )
        return withRouterTestServer(config, async ({ runtime }) => {
          await runtime.probeCandidate({ provider: 'wb-global', model: 'm1', key: 'wb-global/m1' })
          const window = runtime.probeWindows.get('wb-global/m1')
          assert.ok(window && window.length > 0, 'probe must record a result')
          assert.equal(window[window.length - 1].ok, true, 'probe must succeed against a thinking-rejecting upstream')
          assert.equal(mock.requests.length, 1)
          assert.equal(mock.requests[0].body.thinking, undefined, 'custom provider probe must not send thinking:disabled')
        })
      })
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F2: POST /sets and PUT /sets/:name must answer with the NORMALIZED set.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F2: set mutations answer with the normalized set object', () => {
  it('POST /sets with a whitespace name returns set.name normalized', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const created = await fetch(`${baseUrl}/sets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'my set', models: [{ provider: 'groq', model: 'openai/gpt-oss-120b' }] }),
      })
      assert.equal(created.status, 201)
      const body = await created.json()
      assert.ok(body.set, 'set field must reference the created group, not the active one')
      assert.equal(body.set.name, 'my-set')
      assert.ok(body.router?.sets?.['my-set'], 'router payload must contain the normalized group')
    })
  })

  it('PUT /sets/:name renaming to a whitespace name returns set.name normalized', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const renamed = await fetch(`${baseUrl}/sets/test-set`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'renamed set' }),
      })
      assert.equal(renamed.status, 200)
      const body = await renamed.json()
      assert.ok(body.set, 'set field must reference the renamed group')
      assert.equal(body.set.name, 'renamed-set')
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F3: dangerous names (., .., __proto__) are explicitly rejected — they are
// 📖 unreachable via URLs (WHATWG normalizes ../) and unsafe as object keys.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F3: dangerous group / provider names are rejected', () => {
  it('POST /sets rejects ".", "..", "__proto__" with 400', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const name of ['.', '..', '__proto__']) {
        const response = await fetch(`${baseUrl}/sets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, models: [] }),
        })
        assert.equal(response.status, 400, `name=${name} must be rejected`)
      }
    })
  })

  it('PUT /sets/:name rejects a dangerous new name with 400', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/sets/test-set`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '..' }),
      })
      assert.equal(response.status, 400)
    })
  })

  it('normalizeRouterSetName refuses dangerous names', () => {
    for (const name of ['.', '..', '__proto__', 'constructor', 'prototype']) {
      assert.equal(normalizeRouterSetName(name, 'fallback'), 'fallback', name)
    }
    assert.equal(normalizeRouterSetName('稳定免费', ''), '稳定免费')
  })

  it('normalizeCustomProvidersSection drops dangerous keys and leaves the prototype untouched', () => {
    // 📖 JSON.parse creates '__proto__' as a real own property (object literals
    // cannot): this reproduces the on-disk config shape exactly.
    const rawWithProto = JSON.parse('{"__proto__":{"url":"https://b.test/v1/chat/completions","models":[["m2"]]},"..":{"url":"https://a.test/v1/chat/completions","models":[["m1"]]},".":{"url":"https://c.test/v1/chat/completions","models":[["m3"]]},"ok":{"url":"https://d.test/v1/chat/completions","models":[["m4"]]}}')
    const out = normalizeCustomProvidersSection(rawWithProto)
    assert.deepEqual(Object.keys(out), ['ok'])
    assert.equal(out.__proto__, Object.prototype, 'no prototype pollution')
  })

  it('normalizeRouterConfig drops dangerous set names instead of storing them', () => {
    const router = normalizeRouterConfig(JSON.parse('{"activeSet":"ok","sets":{"ok":{"name":"ok","models":[]},"__proto__":{"name":"__proto__","models":[]},"..":{"name":"..","models":[]}}}'))
    assert.deepEqual(Object.keys(router.sets), ['ok'])
    assert.equal(router.sets.__proto__, Object.prototype)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F4: deriveCustomEnvVarName must stay collision-free for CJK keys.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F4: CJK provider keys derive unique env var names', () => {
  it('two CJK keys no longer collapse to the same FCM_CUSTOM_ name', () => {
    const a = deriveCustomEnvVarName('工作助手')
    const b = deriveCustomEnvVarName('稳定免费')
    assert.notEqual(a, b, 'CJK keys must not collide on one env var name')
    assert.match(a, /^FCM_CUSTOM_[A-Za-z0-9_]+$/)
    assert.match(b, /^FCM_CUSTOM_[A-Za-z0-9_]+$/)
    assert.equal(deriveCustomEnvVarName('工作助手'), a, 'derivation must be deterministic')
  })

  it('ASCII keys keep their stable historical names', () => {
    assert.equal(deriveCustomEnvVarName('ollama-local'), 'FCM_CUSTOM_OLLAMA_LOCAL')
    assert.equal(deriveCustomEnvVarName('lm.studio2'), 'FCM_CUSTOM_LM_STUDIO2')
    assert.equal(deriveCustomEnvVarName('x'), 'FCM_CUSTOM_X')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 B1-R (review v3): sanitizeHeaderValue must be a TOTAL function. A lone
// 📖 surrogate (e.g. \ud800 in a config key or model id) used to make
// 📖 encodeURIComponent throw URIError → writeHead failed AFTER markSuccess →
// 📖 the outer catch booked it as a NETWORK failure (502 + breaker damage +
// 📖 requestLog double record). The outer catch must also never blame the
// 📖 upstream for a LOCAL header failure.
// ═══════════════════════════════════════════════════════════════════════════════

describe('B1-R: lone surrogates never break routing or damage health', () => {
  const surrogateModelDef = (url) => ({ url, apiKey: 'sk-su-test', models: [['m\uD800x', 'M SU', 'B', '-', '128k']] })
  const surrogateKeyDef = (url) => ({ url, apiKey: 'sk-su-test', models: [['m-cn', 'M CN', 'B', '-', '128k']] })

  it('sanitizeHeaderValue maps a lone surrogate to a printable escape (unit)', async () => {
    await withRouterTestServer(buildRouterTestConfig([]), async ({ runtime }) => {
      const out = runtime.sanitizeHeaderValue('m\uD800x')
      assert.ok(/^[\x20-\x7e]+$/.test(out), `output must be printable ASCII, got ${JSON.stringify(out)}`)
      const decoded = decodeURIComponent(out)
      assert.ok(decoded.length >= 2, 'escaped output must stay decodable')
      assert.equal(runtime.sanitizeHeaderValue('a\uDBFFb').includes('%EF%BF%BD'), true)
    })
  })

  it('classify predicate: URIError / ERR_INVALID_CHAR are LOCAL failures, not network', async () => {
    await withRouterTestServer(buildRouterTestConfig([]), async ({ runtime }) => {
      assert.equal(runtime.isLocalHeaderWriteError(new URIError('URI malformed')), true)
      const nodeHeaderError = new TypeError('Invalid character in header content')
      nodeHeaderError.code = 'ERR_INVALID_CHAR'
      assert.equal(runtime.isLocalHeaderWriteError(nodeHeaderError), true)
      assert.equal(runtime.isLocalHeaderWriteError(new Error('fetch failed')), false)
    })
  })

  it('lone-surrogate model id via pinned call → 200, served bookkeeping, breaker untouched, single requestLog entry', async () => {
    await withMockUpstream(() => ({}), async (mock) => {
      await withCustomProvidersApplied({ '工作助手': surrogateModelDef(mock.url) }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('test-set', [{ provider: '工作助手', model: 'm\uD800x', priority: 1 }]),
          { '工作助手': surrogateModelDef(mock.url) },
        )
        return withRouterTestServer(config, async ({ runtime, baseUrl }) => {
          const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fcm:@工作助手/m\uD800x', messages: [{ role: 'user', content: 'hi' }] }),
          })
          const text = await response.text()
          assert.equal(response.status, 200, `expected 200, got ${response.status}: ${text}`)
          assert.equal(JSON.parse(text).id, 'chatcmpl-cn')
          const modelHeader = assertPrintableAsciiHeader(response, 'x-fcm-router-model')
          assert.ok(modelHeader.includes('%EF%BF%BD'), 'lone surrogate must surface as the U+FFFD escape')
          assertPrintableAsciiHeader(response, 'x-fcm-v2-decision')
          assert.equal(mock.requests.length, 1, 'the call must reach the real mock upstream')
          const breaker = runtime.breakers.get('工作助手/m\uD800x')
          assert.ok(breaker, 'breaker entry must exist for the served model')
          assert.equal(breaker.consecutiveFailures, 0, 'a local header bug must never damage upstream health')
          assert.equal(breaker.state, 'CLOSED')
          assert.equal(runtime.requestLog.length, 1, 'requestLog must not double-record')
          assert.equal(runtime.requestLog[0].status, 200)
        })
      })
    })
  })

  it('lone-surrogate provider key via pinned call → 200 with clean accounting', async () => {
    await withMockUpstream(() => ({}), async (mock) => {
      await withCustomProvidersApplied({ 'p\uD800': surrogateKeyDef(mock.url) }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('test-set', [{ provider: 'p\uD800', model: 'm-cn', priority: 1 }]),
          { 'p\uD800': surrogateKeyDef(mock.url) },
        )
        return withRouterTestServer(config, async ({ runtime, baseUrl }) => {
          const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fcm:@p\uD800/m-cn', messages: [{ role: 'user', content: 'hi' }] }),
          })
          const text = await response.text()
          assert.equal(response.status, 200, `expected 200, got ${response.status}: ${text}`)
          assertPrintableAsciiHeader(response, 'x-fcm-router-model')
          assert.equal(mock.requests.length, 1)
          const breaker = runtime.breakers.get('p\uD800/m-cn')
          assert.ok(breaker, 'breaker entry must exist for the served model')
          assert.equal(breaker.consecutiveFailures, 0)
          assert.equal(runtime.requestLog.length, 1)
          assert.equal(runtime.requestLog[0].status, 200)
        })
      })
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 B1-L (review v3): percent-encoding triples CJK bytes; without a cap,
// 📖 ~600+ Chinese chars in a model id blow past the client's 16KB header limit
// 📖 (UND_ERR_HEADERS_OVERFLOW). The two model headers get the same 480 cap as
// 📖 x-fcm-v2-decision, and a truncation must never cut an escape sequence.
// ═══════════════════════════════════════════════════════════════════════════════

describe('B1-L: decision model headers are capped, truncation never splits an escape', () => {
  it('headerValueForWire caps at 480 chars and stays decodable (unit)', async () => {
    await withRouterTestServer(buildRouterTestConfig([]), async ({ runtime }) => {
      const longCjk = '模'.repeat(700)
      const out = runtime.headerValueForWire(longCjk)
      assert.ok(out.length <= 480, `capped output must be <= 480 chars, got ${out.length}`)
      const decoded = decodeURIComponent(out)
      assert.ok(longCjk.startsWith(decoded), 'decoded truncated value must be a prefix of the raw value')
      const emojiValue = '🚀'.repeat(200)
      const out2 = runtime.headerValueForWire(emojiValue)
      assert.ok(out2.length <= 480, `capped output must be <= 480 chars, got ${out2.length}`)
      const decoded2 = decodeURIComponent(out2)
      assert.ok(emojiValue.startsWith(decoded2), 'multi-byte escapes must be cut on sequence boundaries')
      const asciiValue = `${'a'.repeat(4000)}%tail`
      const out3 = runtime.headerValueForWire(asciiValue)
      assert.ok(out3.length <= 480)
      assert.ok(!out3.endsWith('%'), 'a pure-ASCII value must never end on a dangling %')
      assert.equal(runtime.headerValueForWire('short/cjk-模型').length < 480, true, 'short values pass through uncapped')
    })
  })

  it('700-Chinese-char model id → client 200 (no header overflow) with capped headers', async () => {
    await withMockUpstream(() => ({}), async (mock) => {
      const longModel = '模'.repeat(700)
      const longDef = (url) => ({ url, apiKey: 'sk-long-test', models: [[longModel, 'LONG', 'B', '-', '128k']] })
      await withCustomProvidersApplied({ 'longcjk': longDef(mock.url) }, async () => {
        const config = buildCustomProviderTestConfig(
          buildCustomProviderRouterConfig('test-set', [{ provider: 'longcjk', model: longModel, priority: 1 }]),
          { 'longcjk': longDef(mock.url) },
        )
        return withRouterTestServer(config, async ({ runtime, baseUrl }) => {
          const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: `fcm:@longcjk/${longModel}`, messages: [{ role: 'user', content: 'hi' }] }),
          })
          const text = await response.text()
          assert.equal(response.status, 200, `expected 200 (undici would throw UND_ERR_HEADERS_OVERFLOW on a >16KB head), got ${response.status}: ${text.slice(0, 200)}`)
          assert.equal(JSON.parse(text).id, 'chatcmpl-cn')
          for (const name of ['x-fcm-router-model', 'x-fcm-v2-model', 'x-fcm-v2-decision']) {
            const value = assertPrintableAsciiHeader(response, name)
            assert.ok(value.length <= 480, `${name} must be capped at 480 chars, got ${value.length}`)
            decodeURIComponent(value)
          }
          assert.equal(mock.requests.length, 1)
          assert.equal(runtime.requestLog.length, 1)
        })
      })
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F5 (review v3): /sets/:name and /api/key/:name lookups walked the prototype
// 📖 chain — __proto__/constructor/toString answered 200 as phantom groups.
// 📖 Every existence check must be own-property only.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F5: set/provider lookups are own-property only (no prototype shadows)', () => {
  it('prototype-named sets are phantoms: PUT/DELETE/activate/models all 404 and never mutate', async () => {
    const config = buildRouterTestConfig([{ provider: 'groq', model: 'openai/gpt-oss-120b', priority: 1 }])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      const put = await fetch(`${baseUrl}/sets/__proto__`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'from-proto', models: [] }),
      })
      assert.equal(put.status, 404, `PUT /sets/__proto__ must be a phantom 404, got ${put.status}`)
      assert.equal((await fetch(`${baseUrl}/sets/__proto__`, { method: 'DELETE' })).status, 404)
      assert.equal((await fetch(`${baseUrl}/sets/__proto__/activate`, { method: 'POST' })).status, 404)
      assert.equal((await fetch(`${baseUrl}/sets/constructor/models`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'groq', model: 'm' }) })).status, 404)
      assert.equal((await fetch(`${baseUrl}/sets/toString/models`)).status, 404)
      assert.equal((await fetch(`${baseUrl}/sets/valueOf/reorder`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: [] }) })).status, 404)
      // 📖 the phantom PUT must not have created anything on disk/config
      const list = await (await fetch(`${baseUrl}/sets`)).json()
      const listText = JSON.stringify(list)
      assert.ok(!listText.includes('from-proto'), 'no phantom group may be created via the prototype chain')
    })
  })

  it('POST /sets rejects every Object.prototype member name with 400', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const name of ['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString']) {
        const response = await fetch(`${baseUrl}/sets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, models: [] }),
        })
        assert.equal(response.status, 400, `name=${name} must be rejected as unsafe`)
      }
    })
  })

  it('/api/key/:name is own-property only: prototype names answer 404', async () => {
    const config = buildRouterTestConfig([])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      assert.equal((await fetch(`${baseUrl}/api/key/__proto__`)).status, 404)
      assert.equal((await fetch(`${baseUrl}/api/key/toString`)).status, 404)
      assert.equal((await fetch(`${baseUrl}/api/key/constructor/test`, { method: 'POST' })).status, 404)
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F6 (review v3): a literal % in a model name must be escaped in the encoded
// 📖 path so decodeURIComponent(header) round-trips (模型%41 must not decode to
// 📖 模型A). Pure-ASCII values keep their byte-identical fast path.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F6: literal % escapes make header decoding lossless', () => {
  it('sanitizeHeaderValue escapes % in the encoded path; ASCII stays byte-identical', async () => {
    await withRouterTestServer(buildRouterTestConfig([]), async ({ runtime }) => {
      const out = runtime.sanitizeHeaderValue('模型%41')
      assert.equal(out, '%E6%A8%A1%E5%9E%8B%2541')
      assert.equal(decodeURIComponent(out), '模型%41', 'decode must round-trip the original value')
      const out2 = runtime.sanitizeHeaderValue('50%模型')
      assert.equal(decodeURIComponent(out2), '50%模型')
      assert.equal(runtime.sanitizeHeaderValue('ollama-local/qwen3:14b'), 'ollama-local/qwen3:14b', 'pure-ASCII fast path must stay byte-identical')
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F7 (review v3): a crafted ASCII key can spell another key's derived env var
// 📖 name (____82f23393 → FCM_CUSTOM_____82F23393, the name 工作助手 derives).
// 📖 Derivation must disambiguate deterministically against the taken set.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F7: derived env var names never collide', () => {
  it('a crafted ASCII key cannot spell another key\'s derived name when one is taken', () => {
    const cjkName = deriveCustomEnvVarName('工作助手')
    const taken = new Set([cjkName])
    const crafted = deriveCustomEnvVarName('____82f23393', taken)
    assert.notEqual(crafted, cjkName, 'a taken derived name must be disambiguated')
    assert.match(crafted, /^FCM_CUSTOM_[A-Za-z0-9_]+$/)
    assert.ok(crafted.length <= 64, `env var name must stay within 64 chars, got ${crafted.length}`)
    assert.equal(deriveCustomEnvVarName('____82f23393'), 'FCM_CUSTOM_____82F23393', 'without a taken set the historical name is unchanged')
  })

  it('applyCustomProviders gives colliding keys distinct env vars, deterministically across re-applies', async () => {
    const def = () => ({ url: 'https://collide.test/v1/chat/completions', models: [['m1', 'M1', 'B', '-', '128k']] })
    const wave = { '工作助手': def(), '____82f23393': def() }
    let firstNames = null
    await withCustomProvidersApplied(wave, () => {
      firstNames = [ENV_VAR_NAMES['工作助手'], ENV_VAR_NAMES['____82f23393']]
      assert.notEqual(firstNames[0], firstNames[1], 'two custom keys must never share one env var')
      for (const name of firstNames) {
        assert.match(name, /^FCM_CUSTOM_[A-Za-z0-9_]+$/)
        assert.ok(name.length <= 64)
      }
    })
    applyCustomProviders({ customProviders: wave })
    try {
      assert.deepEqual([ENV_VAR_NAMES['工作助手'], ENV_VAR_NAMES['____82f23393']], firstNames, 'derivation must be deterministic across re-applies')
    } finally {
      applyCustomProviders({})
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F7-R (review v4): two residual derivation defects.
// 📖 (1) The `_H<hash>` disambiguation was appended ONCE without re-checking the
// 📖 taken set — a crafted chain (`____82F23393_H82F23393` first, `____82f23393`
// 📖 second) made 工作助手's suffixed name land back on the crafted key's name.
// 📖 (2) Astral (surrogate-pair) keys expand per UTF-16 code unit, so 23+ emoji
// 📖 keys derived 65–99 char names that break CUSTOM_ENV_VAR_RE's 64-char cap.
// ═══════════════════════════════════════════════════════════════════════════════

const ENV_VAR_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

describe('F7-R: suffix loop re-checks taken names; astral keys stay within 64 chars', () => {
  it('three-key crafted chain yields three distinct names in the colliding order (suffix loop)', () => {
    const taken = new Set()
    const names = []
    for (const key of ['____82F23393_H82F23393', '____82f23393', '工作助手']) {
      const name = deriveCustomEnvVarName(key, taken)
      assert.ok(!taken.has(name), `${key} derived ${name}, which is already taken`)
      taken.add(name)
      names.push(name)
    }
    assert.equal(new Set(names).size, 3, 'all three keys must own distinct env vars')
    for (const name of names) {
      assert.match(name, ENV_VAR_SHAPE)
      assert.ok(name.length <= 64, `name must stay within 64 chars, got ${name.length}: ${name}`)
    }
    // 📖 Deterministic across replays: the same chain in the same order derives
    // 📖 the same names (config key order is stable across restarts).
    const taken2 = new Set()
    const names2 = []
    for (const key of ['____82F23393_H82F23393', '____82f23393', '工作助手']) {
      const name = deriveCustomEnvVarName(key, taken2)
      taken2.add(name)
      names2.push(name)
    }
    assert.deepEqual(names2, names, 'derivation must be deterministic across replays')
  })

  it('astral (surrogate-pair) keys derive names within the 64-char env var shape', () => {
    for (const count of [20, 22, 23, 30, 40]) {
      const name = deriveCustomEnvVarName('🚀'.repeat(count))
      assert.match(name, ENV_VAR_SHAPE, `${count} emoji must still derive a legal env var name, got ${name} (${name.length} chars)`)
    }
    const a = deriveCustomEnvVarName('🚀'.repeat(23))
    const b = deriveCustomEnvVarName('🎯'.repeat(23))
    assert.notEqual(a, b, 'two distinct astral keys must not share one env var')
    const taken = new Set([a, b])
    const c = deriveCustomEnvVarName('🚀'.repeat(23), taken)
    assert.notEqual(c, a, 'a taken astral name must be disambiguated')
    assert.match(c, ENV_VAR_SHAPE)
  })

  it('applyCustomProviders gives the crafted three-key wave distinct env vars, stable across re-applies', async () => {
    const def = () => ({ url: 'https://collide.test/v1/chat/completions', models: [['m1', 'M1', 'B', '-', '128k']] })
    const wave = { '____82F23393_H82F23393': def(), '____82f23393': def(), '工作助手': def() }
    let firstNames = null
    await withCustomProvidersApplied(wave, () => {
      firstNames = Object.keys(wave).map((key) => ENV_VAR_NAMES[key])
      assert.equal(new Set(firstNames).size, 3, 'three custom keys must never share one env var')
      for (const name of firstNames) {
        assert.match(name, ENV_VAR_SHAPE)
        assert.ok(name.length <= 64)
      }
    })
    applyCustomProviders({ customProviders: wave })
    try {
      assert.deepEqual(Object.keys(wave).map((key) => ENV_VAR_NAMES[key]), firstNames, 'derivation must be deterministic across re-applies')
    } finally {
      applyCustomProviders({})
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F8 (review v4): getSet still walked the prototype chain — fcm:__proto__ /
// 📖 fcm:toString answered 503 ("all models unavailable") instead of 404.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F8: getSet is own-property only', () => {
  it('fcm:<prototype-name> answers 404 as a phantom set (was 503)', async () => {
    const config = buildRouterTestConfig([{ provider: 'groq', model: 'openai/gpt-oss-120b', priority: 1 }])
    await withRouterTestServer(config, async ({ runtime, baseUrl }) => {
      assert.equal(runtime.getSet('__proto__'), null, 'getSet must not walk the prototype chain')
      assert.equal(runtime.getSet('toString'), null)
      assert.notEqual(runtime.getSet('test-set'), null, 'a real set must still resolve')
      for (const setName of ['__proto__', 'toString']) {
        const response = await fetch(`${baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: `fcm:${setName}`, messages: [{ role: 'user', content: 'hi' }] }),
        })
        const text = await response.text()
        assert.equal(response.status, 404, `fcm:${setName} must 404 as a phantom set, got ${response.status}: ${text.slice(0, 200)}`)
      }
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 📖 F9 (review v4): POST /sets/:name/sync skipped the unsafe-name gate every
// 📖 other /sets/:name route applies (F3/F5) — prototype-named targets reached
// 📖 syncSet and answered 200 {ok:false} instead of 400.
// ═══════════════════════════════════════════════════════════════════════════════

describe('F9: /sets/:name/sync rejects unsafe names at the entry', () => {
  it('prototype-named sync targets answer 400 unsafe_set_name', async () => {
    const config = buildRouterTestConfig([{ provider: 'groq', model: 'openai/gpt-oss-120b', priority: 1 }])
    await withRouterTestServer(config, async ({ baseUrl }) => {
      for (const setName of ['__proto__', 'toString', 'constructor']) {
        const response = await fetch(`${baseUrl}/sets/${setName}/sync`, { method: 'POST' })
        const text = await response.text()
        assert.equal(response.status, 400, `POST /sets/${setName}/sync must be rejected at the entry, got ${response.status}: ${text.slice(0, 200)}`)
        assert.ok(text.includes('unsafe_set_name'), `the error code must be unsafe_set_name, got ${text.slice(0, 200)}`)
      }
    })
  })
})
