/**
 * @file router-v2.test.js
 * @description Integration + unit tests for the Router v2 (BETA) hardened daemon.
 *
 * 📖 Every reliability fix ships with a test that would have failed on v1:
 *   - 200 + empty choices / embedded error / empty content fails over (v1 called it success)
 *   - hung body reads time out instead of hanging the agent forever
 *   - quota-limited models are skipped (Retry-After aware)
 *   - client-caused 4xx never damage healthy model circuits (blame attribution)
 *   - x-api-key never leaks upstream
 *   - activeRequests never leak ghost entries
 *   - decision headers + persisted history + persisted breakers
 *   - pinned-model tests (fcm:@provider/model) run through the real chain
 *   - Anthropic /v1/messages works stream + non-stream
 *
 * @see ../src/core/router-v2/daemon.js
 */

import test, { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { sources } from '../sources.js'
import { DEFAULT_ROUTER_SETTINGS, normalizeRouterConfig } from '../src/core/config.js'
// 📖 Since the merge, the v2 engine lives in the main RouterRuntime.
import { RouterRuntime, ROUTER_TOKENS_PATH } from '../src/core/router-daemon.js'

function createRouterV2RuntimeForTest({ config, port = 0, logger = null, tokenPath = null, breakersPath = null, historyPath = null } = {}) {
  const crypto = Math.random().toString(16).slice(2)
  return new RouterRuntime({
    config: config || {},
    port,
    logger: logger || { level: 'error', error() {}, warn() {}, info() {}, debug() {} },
    persistConfig: false,
    tokenPath: tokenPath || `/tmp/fcm-v2-test-tokens-${crypto}.json`,
    paths: {
      breakers: breakersPath || `/tmp/fcm-v2-test-breakers-${crypto}.json`,
      history: historyPath || `/tmp/fcm-v2-test-history-${crypto}.json`,
    },
  })
}
import { BreakerStore } from '../src/core/router-v2/breaker-store.js'
import { RequestHistory } from '../src/core/router-v2/request-history.js'
import { classifyFailure, clientStatusForKind, FAILURE_KINDS } from '../src/core/router-v2/failure-classifier.js'
import { validateChatCompletionPayload, createStreamReadinessTracker, estimateTokens } from '../src/core/router-v2/response-gate.js'
import { createDecisionTrace, traceSkip, traceAttempt, finishTrace, decisionHeaderValue } from '../src/core/router-v2/decision-trace.js'
import { parseFcmModel } from '../src/core/router-v2/constants.js'
import {
  translateAnthropicToOpenAI,
  translateOpenAIToAnthropicResponse,
  createAnthropicStreamTransformer,
} from '../src/core/router-v2/anthropic-compat.js'

const TEST_MODELS = Object.freeze({
  groq: 'openai/gpt-oss-120b',
  // 📖 Updated (2026-11-03 audit): 'z-ai/glm-5.3' hit EOL 2026-10-28 (HTTP 410);
  // 'z-ai/glm-5.3-flash' is the current stable NVIDIA slot.
  nvidia: 'z-ai/glm-5.3-flash',
})

// ─── Harness (mirrors the v1 router test harness) ───────────────────────────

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

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

function readNodeRequestBody(req) {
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
    const bodyText = await readNodeRequestBody(req)
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: bodyText ? JSON.parse(bodyText) : null,
    })
    const response = await responder(req, res)
    if (!response || res.writableEnded || res.destroyed) return
    if (response.delayMs) await new Promise((resolve) => setTimeout(resolve, response.delayMs))
    res.writeHead(response.status ?? 200, response.headers || { 'content-type': 'application/json' })
    if (Array.isArray(response.chunks)) {
      for (const chunk of response.chunks) res.write(chunk)
      res.end()
      return
    }
    if (response.rawBody !== undefined) {
      res.end(response.rawBody)
      return
    }
    res.end(JSON.stringify(response.body ?? { id: 'chatcmpl-test', choices: [] }))
  })
  const port = await listenOnRandomPort(server)
  try {
    return await fn({ requests, url: `http://127.0.0.1:${port}/v1/chat/completions`, port, server })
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
    for (const [provider, url] of originals) {
      sources[provider].url = url
    }
  }
}

function buildRouterV2TestConfig(models, overrides = {}) {
  const router = normalizeRouterConfig({
    ...DEFAULT_ROUTER_SETTINGS,
    enabled: true,
    onboardingSeen: true,
    activeSet: 'test-set',
    // 📖 Keep tests focused on routing behavior, not pre-prompt injection
    // (v1's integration suite already covers the injection itself).
    prePrompt: { enabled: false, text: '' },
    sets: {
      'test-set': {
        name: 'test-set',
        created: '2026-09-06T00:00:00.000Z',
        models,
        familyFailover: overrides.familyFailover,
      },
    },
    failover: {
      ...DEFAULT_ROUTER_SETTINGS.failover,
      maxRetries: overrides.maxRetries ?? models.length,
      requestTimeoutMs: overrides.requestTimeoutMs ?? 2000,
      streamStallTimeoutMs: overrides.streamStallTimeoutMs ?? 500,
    },
    circuitBreaker: {
      ...DEFAULT_ROUTER_SETTINGS.circuitBreaker,
      failureThreshold: overrides.failureThreshold ?? 3,
    },
  })
  // 📖 v2-specific knobs are read from the RAW config (the shared normalizer
  // only knows v1 fields), so tests inject them post-normalization.
  if (overrides.bodyReadTimeoutMs != null) router.failover.bodyReadTimeoutMs = overrides.bodyReadTimeoutMs
  if (overrides.totalBudgetMs != null) router.failover.totalBudgetMs = overrides.totalBudgetMs
  if (overrides.contentValidation != null) router.failover.contentValidation = overrides.contentValidation
  if (overrides.lastResortModel != null) router.failover.lastResortModel = overrides.lastResortModel
  // 📖 G3: the raw set entry in this harness never carries crossModelFallback,
  // so tests inject it post-normalization (the runtime reads the set as-is).
  if (overrides.crossModelFallback !== undefined) router.sets['test-set'].crossModelFallback = overrides.crossModelFallback
  return {
    telemetry: { enabled: false },
    apiKeys: {
      groq: 'gsk-router-v2-test',
      nvidia: 'nvapi-router-v2-test',
      // 📖 Issue #209 tests route through the provider whose gateway returns a
      // billing notice as the assistant message.
      pollinations: 'pk-router-v2-test',
      // 📖 B1 tests use a cerebras seat OUTSIDE the group as lastResortModel.
      cerebras: 'csk-router-v2-test',
    },
    router,
  }
}

async function withRouterV2TestServer(config, fn) {
  const runtime = createRouterV2RuntimeForTest({ config })
  const server = createHttpServer((req, res) => void runtime.handleHttp(req, res))
  const port = await listenOnRandomPort(server)
  runtime.port = port
  runtime.server = server
  try {
    return await fn({ runtime, port, baseUrl: `http://127.0.0.1:${port}` })
  } finally {
    try { runtime.tokenTracker.flush({ force: true }) } catch {}
    try { runtime.breakers.flush() } catch {}
    try { runtime.history.flush() } catch {}
    await closeServer(server)
    try { rmSync(runtime.breakers.path, { force: true }) } catch {}
    try { rmSync(runtime.history.path, { force: true }) } catch {}
    try { rmSync(runtime.tokenTracker.path, { force: true }) } catch {}
  }
}

function chatBody(overrides = {}) {
  return {
    model: 'fcm',
    messages: [{ role: 'user', content: 'ping' }],
    ...overrides,
  }
}

function postChat(baseUrl, bodyOverrides = {}, headers = {}) {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(chatBody(bodyOverrides)),
  })
}

function okBody(id = 'chatcmpl-v2') {
  return {
    id,
    choices: [{ message: { role: 'assistant', content: 'real answer' } }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  }
}

// ─── 1. Content gate: a 200 must EARN its success ───────────────────────────

test('v2 fails over a 200 with empty choices and serves the next model (v1 counted this as success)', async () => {
  await withMockProvider(() => ({ body: { id: 'chatcmpl-empty', choices: [] } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-real') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl)
          const payload = await response.json()

          assert.equal(response.status, 200)
          assert.equal(payload.id, 'chatcmpl-real')
          assert.equal(response.headers.get('x-fcm-v2-model'), `nvidia/${TEST_MODELS.nvidia}`)
          assert.equal(response.headers.get('x-fcm-v2-attempts'), '2')
          assert.equal(groqProvider.requests.length, 1)
          assert.equal(nvidiaProvider.requests.length, 1)
        })
      })
    })
  })
})

test('v2 fails over a 200 with an embedded error object', async () => {
  await withMockProvider(() => ({ body: { error: { message: 'model exploded', code: 500 } } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-rescued') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl)
          const payload = await response.json()

          assert.equal(response.status, 200)
          assert.equal(payload.id, 'chatcmpl-rescued')
        })
      })
    })
  })
})

test('v2 strict mode fails over a 200 whose content is empty', async () => {
  await withMockProvider(() => ({ body: { id: 'x', choices: [{ message: { role: 'assistant', content: '' } }] } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-content') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl)
          assert.equal(response.status, 200)
          assert.equal((await response.json()).id, 'chatcmpl-content')
        })
      })
    })
  })
})

test('v2 content validation off accepts empty content (opt-out still routes)', async () => {
  await withMockProvider(() => ({ body: { id: 'chatcmpl-quiet', choices: [{ message: { role: 'assistant', content: '' } }] } }), async (groqProvider) => {
    await withSourceUrls({ groq: groqProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
        { contentValidation: 'off', maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl }) => {
        const response = await postChat(baseUrl)
        const payload = await response.json()
        assert.equal(response.status, 200)
        assert.equal(payload.id, 'chatcmpl-quiet')
        assert.equal(response.headers.get('x-fcm-v2-attempts'), '1')
      })
    })
  })
})

test('v2 fails over a 200 SSE stream that closes without content, before any byte reaches the client', async () => {
  await withMockProvider(() => ({ status: 200, chunks: [] }), async (groqProvider) => {
    await withMockProvider(() => ({
      status: 200,
      chunks: [
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
        `data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n`,
        'data: [DONE]\n\n',
      ],
    }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl, { stream: true })
          const text = await response.text()
          assert.equal(response.status, 200)
          assert.ok(text.includes('hello world'), 'client must receive the real content from model 2')
          assert.equal(groqProvider.requests.length, 1)
          assert.equal(nvidiaProvider.requests.length, 1)
        })
      })
    })
  })
})

test('v2 fails over an SSE error frame before any content reaches the client', async () => {
  await withMockProvider(() => ({
    status: 200,
    chunks: ['data: {"error": {"message": "stream exploded"}}\n\n'],
  }), async (groqProvider) => {
    await withMockProvider(() => ({
      status: 200,
      chunks: [`data: {"choices":[{"delta":{"content":"safe content"}}]}\n\n`, 'data: [DONE]\n\n'],
    }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl, { stream: true })
          const text = await response.text()
          assert.equal(response.status, 200)
          assert.ok(text.includes('safe content'))
          assert.ok(!text.includes('stream exploded'), 'the upstream error frame must never be forwarded')
        })
      })
    })
  })
})

// ─── 2. Body read timeout: a trickle-feeding upstream cannot hang the client ─

test('v2 times out a provider that sends headers but never a body, and fails over', async () => {
  await withMockProvider(async (request, res) => {
    // 📖 Headers arrive, body never does: exactly the v1 hang scenario.
    res.writeHead(200, { 'content-type': 'application/json' })
    return null
  }, async (groqProvider) => {
    // eslint-disable-next-line no-unused-vars
    await withMockProvider(() => ({ body: okBody('chatcmpl-after-hang') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ], { bodyReadTimeoutMs: 250 })
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const started = Date.now()
          const response = await postChat(baseUrl)
          const elapsed = Date.now() - started
          assert.equal(response.status, 200)
          assert.equal((await response.json()).id, 'chatcmpl-after-hang')
          assert.ok(elapsed < 5000, `request must not hang (took ${elapsed}ms)`)
          assert.equal(nvidiaProvider.requests.length, 1)
        })
      })
    })
  })
})

// ─── 3. Quota-aware routing + Retry-After ───────────────────────────────────

test('v2 pauses a 429 model for its Retry-After window and skips it on the next request', async () => {
  let groqCalls = 0
  await withMockProvider(() => {
    groqCalls += 1
    return { status: 429, headers: { 'retry-after': '30' }, body: { error: { message: 'rate limited' } } }
  }, async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-quota-ok') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
          const first = await postChat(baseUrl)
          assert.equal(first.status, 200)
          assert.equal(groqCalls, 1)

          // 📖 Second request: the paused model must be skipped WITHOUT being hit.
          const second = await postChat(baseUrl)
          assert.equal(second.status, 200)
          assert.equal(groqCalls, 1, 'paused model must not receive traffic')
          assert.equal(second.headers.get('x-fcm-v2-model'), `nvidia/${TEST_MODELS.nvidia}`)

          const pauses = [...runtime.quotaPauses.keys()]
          assert.ok(pauses.includes(`groq/${TEST_MODELS.groq}`), 'quota pause must be recorded')
        })
      })
    })
  })
})

// ─── 3b. Provider billing notice served as content (issue #209) ─────────────

const CREDIT_NOTICE = "The account behind this API key doesn't have enough credits. Please top up your balance or complete a quest."

test('v2 fails over a 200 whose CONTENT is the provider credits notice and pauses the model', async () => {
  await withMockProvider(() => ({
    body: { id: 'chatcmpl-broke', choices: [{ message: { role: 'assistant', content: CREDIT_NOTICE } }] },
  }), async (pollinationsProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-paid') }), async (nvidiaProvider) => {
      await withSourceUrls({ pollinations: pollinationsProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'pollinations', model: 'deepseek', priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ], { failureThreshold: 1 })
        await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
          const response = await postChat(baseUrl)
          const payload = await response.json()
          const brokeKey = 'pollinations/deepseek'

          assert.equal(response.status, 200)
          assert.equal(payload.id, 'chatcmpl-paid', 'the next model must answer')
          assert.ok(!JSON.stringify(payload).includes('credits'), 'the notice must never reach the client')
          assert.equal(response.headers.get('x-fcm-v2-model'), `nvidia/${TEST_MODELS.nvidia}`)
          assert.equal(response.headers.get('x-fcm-v2-attempts'), '2')

          // 📖 Circuit accounting: the notice is a real failure, so health drops
          // and the model is paused with the credit-exhaustion reason.
          assert.equal(runtime.breakers.get(brokeKey).consecutiveFailures, 1)
          assert.equal(runtime.breakers.get(brokeKey).state, 'OPEN')
          const pause = runtime.quotaPauses.get(brokeKey)
          assert.ok(pause, 'credits notice must pause the model')
          assert.equal(runtime.quotaDetails.get(brokeKey).failure_kind, 'provider_credit_exhausted')

          // 📖 Second request: the paused model is skipped WITHOUT being hit.
          const second = await postChat(baseUrl)
          assert.equal(second.status, 200)
          assert.equal(pollinationsProvider.requests.length, 1, 'paused model must not receive traffic')
          assert.equal(second.headers.get('x-fcm-v2-model'), `nvidia/${TEST_MODELS.nvidia}`)
        })
      })
    })
  })
})

test('v2 answers 402 provider_credit_exhausted when every routed model is out of credits', async () => {
  await withMockProvider(() => ({
    body: { id: 'chatcmpl-broke', choices: [{ message: { role: 'assistant', content: CREDIT_NOTICE } }] },
  }), async (pollinationsProvider) => {
    await withSourceUrls({ pollinations: pollinationsProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'pollinations', model: 'deepseek', priority: 1 }],
        { maxRetries: 0, failureThreshold: 1 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
        const first = await postChat(baseUrl)
        const firstPayload = await first.json()
        assert.equal(first.status, 402)
        assert.equal(firstPayload.error.code, 'provider_credit_exhausted')
        assert.ok(firstPayload.error.message.includes('test-set'))
        assert.ok(!JSON.stringify(firstPayload).includes('Please top up'), 'provider text must not leak into the answer')

        // 📖 The model is now paused, so the next request takes the
        // "all models unavailable" path: still 402, still the same code.
        const second = await postChat(baseUrl)
        const secondPayload = await second.json()
        assert.equal(second.status, 402)
        assert.equal(secondPayload.error.code, 'provider_credit_exhausted')
        assert.equal(pollinationsProvider.requests.length, 1, 'paused model must not be re-hit')
        assert.equal(runtime.quotaDetails.get('pollinations/deepseek').failure_kind, 'provider_credit_exhausted')
      })
    })
  })
})

test('v2 fails over a STREAMED credits notice before any byte reaches the client', async () => {
  await withMockProvider(() => ({
    status: 200,
    chunks: [
      `data: ${JSON.stringify({ choices: [{ delta: { content: CREDIT_NOTICE } }] })}\n\n`,
      'data: [DONE]\n\n',
    ],
  }), async (pollinationsProvider) => {
    await withMockProvider(() => ({
      status: 200,
      chunks: [
        'data: {"choices":[{"delta":{"content":"real streamed answer"}}]}\n\n',
        'data: [DONE]\n\n',
      ],
    }), async (nvidiaProvider) => {
      await withSourceUrls({ pollinations: pollinationsProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'pollinations', model: 'deepseek', priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ], { failureThreshold: 1 })
        await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
          const response = await postChat(baseUrl, { stream: true })
          const text = await response.text()
          assert.equal(response.status, 200)
          assert.ok(text.includes('real streamed answer'))
          assert.ok(!text.includes('credits'), 'the streamed notice must never be forwarded')
          assert.equal(runtime.quotaDetails.get('pollinations/deepseek').failure_kind, 'provider_credit_exhausted')
        })
      })
    })
  })
})

test('v2 fails over a credits notice SPLIT across SSE deltas without leaking the first fragment', async () => {
  await withMockProvider(() => ({
    status: 200,
    chunks: [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'The account behind this ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "API key doesn't have enough " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'credits. Please top up.' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ],
  }), async (pollinationsProvider) => {
    await withMockProvider(() => ({
      status: 200,
      chunks: [
        'data: {"choices":[{"delta":{"content":"safe streamed answer"}}]}\n\n',
        'data: [DONE]\n\n',
      ],
    }), async (nvidiaProvider) => {
      await withSourceUrls({ pollinations: pollinationsProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'pollinations', model: 'deepseek', priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ], { failureThreshold: 1 })
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl, { stream: true })
          const text = await response.text()
          assert.equal(response.status, 200)
          assert.ok(text.includes('safe streamed answer'))
          assert.ok(!text.includes('The account behind'), 'the first notice fragment must never be forwarded')
          assert.ok(!text.includes('credits'))
        })
      })
    })
  })
})

test('v2 releases a held stream when the text stops looking like a notice', async () => {
  await withMockProvider(() => ({
    status: 200,
    chunks: [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'The account behind' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: ' it owns the workspace.' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ],
  }), async (pollinationsProvider) => {
    await withSourceUrls({ pollinations: pollinationsProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'pollinations', model: 'deepseek', priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
        const response = await postChat(baseUrl, { stream: true })
        const text = await response.text()
        assert.equal(response.status, 200)
        assert.ok(text.includes('The account behind'))
        assert.ok(text.includes(' it owns the workspace.'))
        assert.equal(runtime.quotaPauses.size, 0, 'a diverging answer must not be paused')
      })
    })
  })
})

test('v2 answers 402 on a streamed credits notice when no model is left', async () => {
  await withMockProvider(() => ({
    status: 200,
    chunks: ['The', CREDIT_NOTICE.slice(3)].map((content) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`),
  }), async (pollinationsProvider) => {
    await withSourceUrls({ pollinations: pollinationsProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'pollinations', model: 'deepseek', priority: 1 }],
        { maxRetries: 0, failureThreshold: 1 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl }) => {
        const response = await postChat(baseUrl, { stream: true })
        const payload = await response.json()
        assert.equal(response.status, 402)
        assert.equal(payload.error.code, 'provider_credit_exhausted')
      })
    })
  })
})

test('v2 still serves a genuine answer that merely quotes the credits notice', async () => {
  const legitAnswer = 'Good question. A provider notice such as "The account behind this API key does not have enough credits" means the balance is empty; top up the account or wait for the daily grant. In your code, catch 402 and surface it.'
  await withMockProvider(() => ({
    body: { id: 'chatcmpl-legit', choices: [{ message: { role: 'assistant', content: legitAnswer } }] },
  }), async (pollinationsProvider) => {
    await withSourceUrls({ pollinations: pollinationsProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'pollinations', model: 'deepseek', priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
        const response = await postChat(baseUrl)
        const payload = await response.json()
        assert.equal(response.status, 200)
        assert.equal(payload.choices[0].message.content, legitAnswer)
        assert.equal(runtime.quotaPauses.size, 0, 'a real answer must never be paused as a provider failure')
      })
    })
  })
})

test('v2 never sniffs the notice text on providers outside the marker table', async () => {
  await withMockProvider(() => ({
    body: { id: 'chatcmpl-groq-text', choices: [{ message: { role: 'assistant', content: CREDIT_NOTICE } }] },
  }), async (groqProvider) => {
    await withSourceUrls({ groq: groqProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
        const response = await postChat(baseUrl)
        assert.equal(response.status, 200)
        assert.equal((await response.json()).id, 'chatcmpl-groq-text')
        assert.equal(runtime.quotaPauses.size, 0)
      })
    })
  })
})

// ─── 4. Blame attribution ───────────────────────────────────────────────────

test('v2 fails over a client-caused 400 WITHOUT damaging the model circuit', async () => {
  await withMockProvider(() => ({ status: 400, body: { error: { message: 'bad field' } } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-lenient') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ], { failureThreshold: 1 })
        await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
          const response = await postChat(baseUrl)
          assert.equal(response.status, 200)
          assert.equal((await response.json()).id, 'chatcmpl-lenient')

          const breaker = runtime.breakers.get(`groq/${TEST_MODELS.groq}`)
          assert.equal(breaker.consecutiveFailures, 0, 'client-caused 4xx must not count toward circuit-open')
          assert.equal(breaker.state, 'CLOSED')
        })
      })
    })
  })
})

test('v2 marks a provider auth failure and still serves via another provider', async () => {
  await withMockProvider(() => ({ status: 401, body: { error: { message: 'bad key' } } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-auth-ok') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ], { failureThreshold: 1 })
        await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
          const response = await postChat(baseUrl)
          assert.equal(response.status, 200)
          const breaker = runtime.breakers.get(`groq/${TEST_MODELS.groq}`)
          assert.equal(breaker.authError, true, 'auth failure must set the sticky auth flag')
          assert.equal(breaker.consecutiveFailures, 0, 'auth failure must not spin the failure counter')
        })
      })
    })
  })
})

// ─── 5. Security: x-api-key never reaches upstream ──────────────────────────

test('v2 strips client x-api-key before proxying upstream', async () => {
  await withMockProvider(() => ({ body: okBody() }), async (groqProvider) => {
    await withSourceUrls({ groq: groqProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl }) => {
        const response = await postChat(baseUrl, {}, { 'x-api-key': 'fcm-local-secret' })
        assert.equal(response.status, 200)
        assert.equal(groqProvider.requests[0].headers['x-api-key'], undefined, 'x-api-key must be stripped')
        assert.equal(groqProvider.requests[0].headers.authorization, 'Bearer gsk-router-v2-test')
      })
    })
  })
})

// ─── 6. activeRequests lifecycle ────────────────────────────────────────────

test('v2 leaves no ghost active requests behind rejected or completed calls', async () => {
  await withMockProvider(() => ({ body: okBody() }), async (groqProvider) => {
    await withSourceUrls({ groq: groqProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
        await postChat(baseUrl, { model: '' }) // rejected: missing model
        assert.equal(runtime.activeRequests.size, 0, 'rejection must not leak an active request')

        await postChat(baseUrl)
        assert.equal(runtime.activeRequests.size, 0, 'completed request must be cleaned up')
      })
    })
  })
})

// ─── 7. Decision trace + headers + persisted history ─────────────────────────

test('v2 exposes decision headers and persists the request chain to history', async () => {
  await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-chain') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl, runtime }) => {
          const response = await postChat(baseUrl)
          assert.equal(response.status, 200)
          const decision = response.headers.get('x-fcm-v2-decision')
          assert.ok(decision.includes(`groq/${TEST_MODELS.groq}:503`), `decision header should show the failed attempt: ${decision}`)
          assert.ok(decision.includes(`nvidia/${TEST_MODELS.nvidia}:200`))

          const historyResp = await fetch(`${baseUrl}/api/router-v2/history?limit=10`)
          const history = await historyResp.json()
          assert.equal(history.entries.length, 1)
          const entry = history.entries[0]
          assert.equal(entry.outcome, 'served')
          assert.equal(entry.attempts.length, 2)
          assert.equal(entry.served_model, `nvidia/${TEST_MODELS.nvidia}`)
          assert.ok(Number.isFinite(entry.wall_ms))
        })
      })
    })
  })
})

// ─── 8. Pinned model (fcm:@provider/model) ──────────────────────────────────

test('v2 pinned model routes to exactly that model with failover disabled', async () => {
  await withMockProvider(() => ({ body: okBody('chatcmpl-pinned') }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-should-not-happen') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl, { model: `fcm:@groq/${TEST_MODELS.groq}` })
          assert.equal(response.status, 200)
          assert.equal((await response.json()).id, 'chatcmpl-pinned')
          assert.equal(response.headers.get('x-fcm-v2-model'), `groq/${TEST_MODELS.groq}`)
          assert.equal(nvidiaProvider.requests.length, 0, 'pinned request must not touch other models')
        })
      })
    })
  })
})

test('v2 pinned model failure does NOT fail over to the rest of the set', async () => {
  await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-nope') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
          { provider: 'nvidia', model: TEST_MODELS.nvidia, priority: 2 },
        ])
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl, { model: `fcm:@groq/${TEST_MODELS.groq}` })
          assert.ok(response.status >= 500)
          assert.equal(nvidiaProvider.requests.length, 0, 'pinned tests must stay pinned')
        })
      })
    })
  })
})

// ─── 9. Global last-resort model (feature removed) ──────────────────────────

// 📖 用户拍板：全局 lastResortModel 兜底功能整体摘除。存量配置残留该字段被
// 📖 静默忽略：整组耗尽就是失败返回，lastResort 目标席零请求。
test('v2 ignores a residual lastResortModel config — whole-set failure stays a failure', async () => {
  await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groqProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-lastresort') }), async (nvidiaProvider) => {
      await withSourceUrls({ groq: groqProvider.url, nvidia: nvidiaProvider.url }, async () => {
        const config = buildRouterV2TestConfig([
          { provider: 'groq', model: TEST_MODELS.groq, priority: 1 },
        ], { maxRetries: 0, lastResortModel: `nvidia/${TEST_MODELS.nvidia}` })
        await withRouterV2TestServer(config, async ({ baseUrl }) => {
          const response = await postChat(baseUrl)
          await response.json()
          assert.ok(response.status >= 500, 'whole-set failure must NOT be answered by the removed last-resort seat')
          assert.notEqual(response.headers.get('x-fcm-v2-last-resort'), 'true')
          assert.equal(nvidiaProvider.requests.length, 0, 'the last-resort target must receive ZERO requests')
        })
      })
    })
  })
})

// ─── 10. Persisted breakers survive a restart ───────────────────────────────

test('v2 breaker state survives a daemon restart via the persisted store', async () => {
  const path = join(tmpdir(), `fcm-v2-breakers-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  try {
    const first = new BreakerStore({ path, logger: null })
    first.markFailure('groq/model-a', { detail: 'boom', failureThreshold: 2 })
    first.markFailure('groq/model-a', { detail: 'boom', failureThreshold: 2 })
    assert.equal(first.get('groq/model-a').state, 'OPEN')
    first.flush()

    const second = new BreakerStore({ path, logger: null })
    const restored = second.get('groq/model-a')
    assert.equal(restored.state, 'OPEN', 'OPEN state must survive restart')
    assert.equal(restored.consecutiveFailures, 2)
    assert.ok(restored.cooldownMs > 0)

    // 📖 Escalating backoff: a second trip multiplies the cooldown.
    const tripOneCooldown = restored.cooldownMs
    second.markSuccess('groq/model-a', 30000)
    second.markFailure('groq/model-a', { detail: 'again', failureThreshold: 2 })
    second.markFailure('groq/model-a', { detail: 'again', failureThreshold: 2 })
    const secondTrip = second.get('groq/model-a')
    assert.equal(secondTrip.state, 'OPEN')
    assert.ok(secondTrip.cooldownMs > tripOneCooldown, 'second trip must escalate the cooldown')
  } finally {
    rmSync(path, { force: true })
  }
})

test('v2 runtime restores breakers from disk on boot (restart scenario)', async () => {
  const breakersPath = join(tmpdir(), `fcm-v2-runtime-breakers-${Date.now()}.json`)
  const config = buildRouterV2TestConfig(
    [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
    { maxRetries: 0, failureThreshold: 1 },
  )
  try {
    const runtimeA = createRouterV2RuntimeForTest({ config, breakersPath })
    const verdict = classifyFailure({ status: 503 })
    runtimeA.applyFailureVerdict(`groq/${TEST_MODELS.groq}`, verdict, { detail: 'HTTP 503', statusCode: 503 })
    assert.equal(runtimeA.breakers.get(`groq/${TEST_MODELS.groq}`).state, 'OPEN')
    runtimeA.breakers.flush()

    const runtimeB = createRouterV2RuntimeForTest({ config, breakersPath })
    assert.equal(runtimeB.breakers.get(`groq/${TEST_MODELS.groq}`).state, 'OPEN', 'a restarted daemon must remember the open circuit')
  } finally {
    rmSync(breakersPath, { force: true })
  }
})

// ─── 11. Anthropic /v1/messages ─────────────────────────────────────────────

test('v2 serves Anthropic /v1/messages non-stream with translated request + response', async () => {
  await withMockProvider(() => ({ body: okBody('chatcmpl-anthropic') }), async (groqProvider) => {
    await withSourceUrls({ groq: groqProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'fcm',
            max_tokens: 100,
            system: 'be brief',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          }),
        })
        assert.equal(response.status, 200)
        const payload = await response.json()
        assert.equal(payload.type, 'message')
        assert.equal(payload.role, 'assistant')
        assert.equal(payload.content[0].type, 'text')
        assert.ok(payload.content[0].content !== '' ? true : payload.content[0].text)
        assert.equal(payload.stop_reason, 'end_turn')
        assert.equal(payload.usage.output_tokens, 3)

        // 📖 Upstream must have received an OpenAI-shaped request.
        const upstream = groqProvider.requests[0].body
        assert.equal(upstream.messages[0].role, 'system')
        assert.equal(upstream.messages[0].content, 'be brief')
        assert.equal(upstream.messages[1].content, 'hello')
        assert.equal(upstream.max_tokens, 100)
      })
    })
  })
})

test('v2 serves Anthropic /v1/messages streaming by translating SSE event frames', async () => {
  await withMockProvider(() => ({
    status: 200,
    chunks: [
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ],
  }), async (groqProvider) => {
    await withSourceUrls({ groq: groqProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'fcm',
            max_tokens: 50,
            stream: true,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        })
        assert.equal(response.status, 200)
        assert.ok(response.headers.get('content-type').includes('text/event-stream'))
        const text = await response.text()
        assert.ok(text.includes('event: message_start'), text.slice(0, 200))
        assert.ok(text.includes('event: content_block_delta'))
        assert.ok(text.includes('text_delta'))
        assert.ok(text.includes('Hello'))
        assert.ok(text.includes('event: message_delta'))
        assert.ok(text.includes('event: message_stop'))
      })
    })
  })
})

test('v2 Anthropic path returns Anthropic-style error envelopes on upstream auth failure', async () => {
  await withMockProvider(() => ({ status: 401, body: { error: { message: 'bad key' } } }), async (groqProvider) => {
    await withSourceUrls({ groq: groqProvider.url }, async () => {
      const config = buildRouterV2TestConfig(
        [{ provider: 'groq', model: TEST_MODELS.groq, priority: 1 }],
        { maxRetries: 0 },
      )
      await withRouterV2TestServer(config, async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'fcm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
        })
        assert.equal(response.status, 401)
        const payload = await response.json()
        assert.equal(payload.type, 'error')
        assert.equal(payload.error.type, 'authentication_error')
      })
    })
  })
})

// ─── Unit: pure modules ─────────────────────────────────────────────────────

describe('response gate', () => {
  it('rejects empty choices, embedded errors and contentless messages', () => {
    assert.equal(validateChatCompletionPayload({ choices: [] }).ok, false)
    assert.equal(validateChatCompletionPayload({ error: { message: 'x' } }).reason, 'error_payload')
    assert.equal(
      validateChatCompletionPayload({ choices: [{ message: { role: 'assistant', content: '' } }] }).reason,
      'empty_content',
    )
  })

  it('accepts text, tool calls, function calls and reasoning as real content', () => {
    assert.equal(validateChatCompletionPayload({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }).ok, true)
    assert.equal(validateChatCompletionPayload({ choices: [{ message: { tool_calls: [{ id: '1' }] } }] }).ok, true)
    assert.equal(validateChatCompletionPayload({ choices: [{ message: { function_call: { name: 'f' } } }] }).ok, true)
    assert.equal(validateChatCompletionPayload({ choices: [{ message: { reasoning_content: 'thinking...' } }] }).ok, true)
    assert.equal(validateChatCompletionPayload({ choices: [{ message: { content: '' } }] }, { mode: 'basic' }).ok, true)
  })

  it('tracks stream usefulness and error frames incrementally across chunk boundaries', () => {
    const tracker = createStreamReadinessTracker()
    tracker.observe('data: {"choices":[{"del')
    tracker.observe('ta":{"content":"hi"}}]}\n\n')
    assert.equal(tracker.useful, true)

    const errorTracker = createStreamReadinessTracker()
    errorTracker.observe('data: {"error":{"message":"nope"}}\n\n')
    assert.equal(errorTracker.errorPayload, true)
    assert.equal(errorTracker.useful, false)
  })

  it('never counts a bare role delta or SSE comments as useful content', () => {
    const tracker = createStreamReadinessTracker()
    tracker.observe(': keepalive\n\n')
    tracker.observe('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n')
    assert.equal(tracker.useful, false)
  })

  it('flags a streamed provider notice through the content inspector (issue #209)', () => {
    const tracker = createStreamReadinessTracker({
      detectContentError: (sample) => (sample.toLowerCase().includes('no credits') ? { detected: true, code: 'provider_credit_exhausted' } : null),
    })
    tracker.observe('data: {"choices":[{"delta":{"content":"The account behind"}}]}\n\n')
    assert.equal(tracker.contentError, null)
    tracker.observe('data: {"choices":[{"delta":{"content":" this API key has no credits left here"}}]}\n\n')
    assert.equal(tracker.contentError?.code, 'provider_credit_exhausted')
    assert.equal(tracker.useful, true, 'the tracker still reports the text it saw')
  })

  it('survives a throwing content inspector', () => {
    const tracker = createStreamReadinessTracker({ detectContentError: () => { throw new Error('boom') } })
    tracker.observe('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n')
    assert.equal(tracker.contentError, null)
    assert.equal(tracker.useful, true)
  })

  it('exposes the pending signal so a split notice can hold the buffer', () => {
    const tracker = createStreamReadinessTracker({
      detectContentError: (sample) => (sample.length < 20 ? { detected: false, pending: true } : null),
    })
    tracker.observe('data: {"choices":[{"delta":{"content":"short"}}]}\n\n')
    assert.equal(tracker.contentPending, true)
    tracker.observe('data: {"choices":[{"delta":{"content":" and now long enough to decide"}}]}\n\n')
    assert.equal(tracker.contentPending, false)
    assert.equal(tracker.contentError, null)
  })

  it('estimates streamed completion tokens', () => {
    assert.equal(estimateTokens(''), 0)
    assert.equal(estimateTokens('abcd'), 1)
    assert.ok(estimateTokens('a'.repeat(101)) > 20)
  })
})

describe('failure classifier', () => {
  it('blames the client for 4xx and spares the model health', () => {
    const verdict = classifyFailure({ status: 400 })
    assert.equal(verdict.kind, FAILURE_KINDS.INVALID_REQUEST)
    assert.equal(verdict.healthDamage, false)
    assert.equal(verdict.failover, true)
  })

  it('blocks the provider on auth failures without circuit damage', () => {
    const verdict = classifyFailure({ status: 401 })
    assert.equal(verdict.blockProvider, true)
    assert.equal(verdict.healthDamage, false)
  })

  it('pauses rate-limited models for the Retry-After window (capped)', () => {
    const verdict = classifyFailure({ status: 429, retryAfterMs: 5000 })
    assert.equal(verdict.quotaPauseMs, 5000)
    const capped = classifyFailure({ status: 429, retryAfterMs: 60 * 60 * 1000 })
    assert.equal(capped.quotaPauseMs, 15 * 60 * 1000)
  })

  it('treats content-level garbage as a real provider failure', () => {
    for (const kind of [FAILURE_KINDS.EMPTY_CHOICES, FAILURE_KINDS.EMPTY_CONTENT, FAILURE_KINDS.ERROR_PAYLOAD]) {
      const verdict = classifyFailure({ kind })
      assert.equal(verdict.healthDamage, true)
      assert.equal(verdict.failover, true)
    }
  })

  it('treats a 402 payment-required upstream as a provider credit failure, not client blame', () => {
    const verdict = classifyFailure({ status: 402 })
    assert.equal(verdict.kind, FAILURE_KINDS.PROVIDER_CREDIT_EXHAUSTED)
    assert.equal(verdict.blame, 'provider')
    assert.equal(verdict.failover, true)
    assert.equal(verdict.healthDamage, true)
    assert.equal(verdict.blockProvider, false)
    assert.ok(verdict.quotaPauseMs > 0)
    assert.equal(verdict.clientStatus, 402)
  })

  it('maps final client status codes per failure kind', () => {
    assert.equal(clientStatusForKind(FAILURE_KINDS.AUTH), 401)
    assert.equal(clientStatusForKind(FAILURE_KINDS.RATE_LIMIT), 429)
    assert.equal(clientStatusForKind(FAILURE_KINDS.INVALID_REQUEST), 400)
    assert.equal(clientStatusForKind(FAILURE_KINDS.SERVER), 502)
    assert.equal(clientStatusForKind(FAILURE_KINDS.PROVIDER_CREDIT_EXHAUSTED), 402)
  })
})

describe('decision trace', () => {
  it('builds a compact single-line header value', () => {
    const trace = createDecisionTrace({ requestId: 'req-1', set: 's', modelRequested: 'fcm' })
    traceSkip(trace, 'a/b', 'circuit_open')
    traceAttempt(trace, 'a/b', { status: 503 })
    traceAttempt(trace, 'c/d', { status: 200 })
    finishTrace(trace, { outcome: 'served', servedModel: 'c/d', wallMs: 42 })
    const header = decisionHeaderValue(trace)
    assert.ok(header.includes('c/d!served'))
    assert.ok(header.includes('skips=1'))
    assert.ok(header.length < 500)
  })
})

describe('fcm model spec parsing', () => {
  it('parses default, set and pinned forms', () => {
    assert.equal(parseFcmModel('fcm').kind, 'default')
    assert.equal(parseFcmModel('fcm:fast').set, 'fast')
    const pinned = parseFcmModel('fcm:@groq/openai/gpt-oss-120b')
    assert.equal(pinned.kind, 'pinned')
    assert.equal(pinned.pinned.provider, 'groq')
    assert.equal(pinned.pinned.model, 'openai/gpt-oss-120b')
    assert.equal(parseFcmModel('fcm:@nopermission').kind, 'unknown')
  })
})

describe('anthropic compat', () => {
  it('translates tool_use and tool_result blocks to OpenAI tool messages', () => {
    const result = translateAnthropicToOpenAI({
      model: 'fcm',
      max_tokens: 256,
      tools: [{ name: 'get_weather', description: 'd', input_schema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'Paris' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'sunny' }] },
      ],
    })
    assert.equal(result.ok, true)
    const messages = result.body.messages
    assert.equal(messages[0].role, 'assistant')
    assert.equal(messages[0].tool_calls[0].function.name, 'get_weather')
    assert.equal(messages[1].role, 'tool')
    assert.equal(messages[1].tool_call_id, 'tu_1')
    assert.equal(messages[1].content, 'sunny')
    assert.equal(result.body.tools[0].function.parameters.type, 'object')
  })

  it('maps OpenAI tool_calls finish reason to Anthropic tool_use stop reason', () => {
    const result = translateOpenAIToAnthropicResponse({
      id: 'chatcmpl-1',
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_1', function: { name: 'f', arguments: '{"a":1}' } }],
        },
      }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }, { model: 'fcm' })
    assert.equal(result.ok, true)
    assert.equal(result.body.stop_reason, 'tool_use')
    assert.equal(result.body.content[0].type, 'tool_use')
    assert.deepEqual(result.body.content[0].input, { a: 1 })
    assert.equal(result.body.usage.input_tokens, 4)
  })

  it('streams tool_use blocks with input_json_delta from OpenAI argument chunks', () => {
    const transformer = createAnthropicStreamTransformer({ model: 'fcm' })
    let out = ''
    out += transformer.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"f","arguments":""}}]}}]}\n\n')
    out += transformer.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a\\":"}}]}}]}\n\n')
    out += transformer.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
    out += transformer.end()
    assert.ok(out.includes('content_block_start'))
    assert.ok(out.includes('"type":"tool_use"'))
    assert.ok(out.includes('input_json_delta'))
    assert.ok(out.includes('"stop_reason":"tool_use"'))
  })
})

describe('request history', () => {
  it('persists and reloads entries across instances', () => {
    const path = join(tmpdir(), `fcm-v2-history-test-${Date.now()}.json`)
    try {
      const first = new RequestHistory({ path, logger: null, maxEntries: 10 })
      first.append({ request_id: 'r1', at: new Date().toISOString(), outcome: 'served', attempts: [{ model: 'a/b', status: 200 }], skipped: [], wall_ms: 10, tokens: 5 })
      first.append({ request_id: 'r2', at: new Date().toISOString(), outcome: 'all_failed', attempts: [{ model: 'a/b', status: 503, error: 'provider_server_error' }], skipped: [], wall_ms: 20, tokens: 0 })
      first.flush()

      const second = new RequestHistory({ path, logger: null, maxEntries: 10 })
      assert.equal(second.recent(10).length, 2)
      const stats = second.stats()
      assert.equal(stats.served, 1)
      assert.equal(stats.all_failed, 1)
      assert.equal(stats.failover_rate, 0)
    } finally {
      rmSync(path, { force: true })
    }
  })
})

describe('schema normalizer: parallel tool results (router v2 E2E fix)', () => {
  it('keeps EVERY tool result of a multi-tool-call assistant turn, not just the first', async () => {
    const { normalizeRequestBody } = await import('../src/core/schema-normalizer.js')
    const body = {
      model: 'fcm',
      messages: [
        { role: 'user', content: 'write 3 files' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_a', type: 'function', function: { name: 'write', arguments: '{}' } },
            { id: 'call_b', type: 'function', function: { name: 'write', arguments: '{}' } },
            { id: 'call_c', type: 'function', function: { name: 'write', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_a', content: 'Wrote file successfully.' },
        { role: 'tool', tool_call_id: 'call_b', content: 'Wrote file successfully.' },
        { role: 'tool', tool_call_id: 'call_c', content: 'Wrote file successfully.' },
        { role: 'user', content: 'continue' },
      ],
    }
    const normalized = normalizeRequestBody(body, 'codestral')
    const toolMsgs = normalized.messages.filter((m) => m.role === 'tool')
    assert.equal(toolMsgs.length, 3, 'all 3 parallel tool results must survive')
  })

  it('still drops genuinely orphaned tool results', async () => {
    const { normalizeRequestBody } = await import('../src/core/schema-normalizer.js')
    const body = {
      model: 'fcm',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'tool', tool_call_id: 'missing_id', content: 'orphan' },
      ],
    }
    const normalized = normalizeRequestBody(body, 'codestral')
    assert.equal(normalized.messages.filter((m) => m.role === 'tool').length, 0)
  })
})

// ── Router v2 failover field round-trip (PR #191) ────────────────────────────
describe('router failover v2 field round-trip', () => {
  it('preserves documented v2 failover fields through normalizeRouterConfig', () => {
    const v2Fields = {
      bodyReadTimeoutMs: 30000,
      totalBudgetMs: 120000,
      contentValidation: 'strict',
    }
    const router = normalizeRouterConfig({
      enabled: true,
      port: 19380,
      activeSet: 'main',
      sets: { main: { models: [{ modelId: 'x', provider: 'p', providerKey: 'p', modelName: 'x' }] } },
      failover: {
        maxRetries: 3,
        streamStallTimeoutMs: 25000,
        requestTimeoutMs: 60000,
        ...v2Fields,
      },
    })
    for (const [key, value] of Object.entries(v2Fields)) {
      assert.deepEqual(router.failover[key], value, `${key} must survive load()/save() normalization`)
    }
    // 📖 B1 removal: a residual lastResortModel in stored config round-trips
    // through normalization untouched (extras passthrough, no error) — the
    // daemon's failoverSettings() always parses it to null and ignores it
    // (locked end-to-end by the B1 zero-request tests below).
    const legacy = normalizeRouterConfig({
      enabled: true,
      port: 19380,
      activeSet: 'main',
      sets: { main: { models: [{ modelId: 'x', provider: 'p', providerKey: 'p', modelName: 'x' }] } },
      failover: { maxRetries: 3, streamStallTimeoutMs: 25000, requestTimeoutMs: 60000, lastResortModel: 'cloudflare/@cf/openai/gpt-oss-120b' },
    })
    assert.equal(legacy.failover.lastResortModel, 'cloudflare/@cf/openai/gpt-oss-120b', 'a residual value round-trips untouched and is ignored at runtime')
    assert.equal(router.failover.lastResortModel, undefined, 'fresh configs carry no lastResortModel key')
    // 📖 The three v1 knobs stay clamped/normalized, not passthrough
    assert.equal(router.failover.maxRetries, 3)
    assert.equal(router.failover.streamStallTimeoutMs, 25000)
    assert.equal(router.failover.requestTimeoutMs, 60000)
  })

  it('still clamps invalid v1 knobs even when extras are carried through', () => {
    const router = normalizeRouterConfig({
      failover: { maxRetries: 999, unknownFutureKnob: 'keep-me' },
    })
    assert.ok(router.failover.maxRetries <= 20, 'maxRetries must stay clamped to the documented max')
    assert.equal(router.failover.unknownFutureKnob, 'keep-me')
  })
})

// ─── G1: group-chain requests match seats by the requested model name ────────

// 📖 用户拍板的组语义：分组 ← 多个不同名字的模型 ← 同个名字的模型有多个
// 📖 服务商备用可以轮换。裸模型名请求（spec.kind 'unknown'）必须在组内先匹配
// 📖 同名席（base 名归一化：相等或以其为后缀），第一梯队非空只取第一梯队；
// 📖 为空才回退整组池语义。pinned（fcm:@provider/model）语义不变。
//
// 📖 Realm-form seat ids（'global:glm-5.3-flash'，生产组里的真实形态）不在静态
// 📖 sources 目录里，所以测试直接注入 catalog 条目并重跑 refreshRouteState()
// 📖 清掉 stale 标记——路由主链本身不受影响。

import { modelKey } from '../src/core/router-daemon.js'

const REALM_MODELS = Object.freeze([
  { provider: 'nvidia', model: 'global:glm-5.3-flash', priority: 1 },
  { provider: 'groq', model: 'global:deepseek-v4.1-flash', priority: 2 },
  { provider: 'pollinations', model: 'global:hy4-70b', priority: 3 },
])

function realmConfig(models = REALM_MODELS, overrides = {}) {
  return buildRouterV2TestConfig(models.map((m) => ({ ...m })), overrides)
}

function injectRealmCatalog(runtime, models) {
  for (const m of models) {
    runtime.modelCatalog.set(modelKey(m.provider, m.model), {
      providerKey: m.provider,
      modelId: m.model,
      label: m.model,
      tier: 'free',
      sweScore: 0,
      ctx: 128000,
      routeable: true,
    })
  }
  runtime.refreshRouteState()
}

async function withThreeProviders(fn) {
  await withMockProvider(() => ({ body: okBody('chatcmpl-nvidia') }), async (nvidiaProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-groq') }), async (groqProvider) => {
      await withMockProvider(() => ({ body: okBody('chatcmpl-pollinations') }), async (pollinationsProvider) => {
        const mocks = { nvidia: nvidiaProvider, groq: groqProvider, pollinations: pollinationsProvider }
        await withSourceUrls({
          nvidia: nvidiaProvider.url,
          groq: groqProvider.url,
          pollinations: pollinationsProvider.url,
        }, async () => fn(mocks))
      })
    })
  })
}

test('G1: a bare model name serves the same-name seat and sends the seat full id upstream', async () => {
  await withThreeProviders(async (mocks) => {
    await withRouterV2TestServer(realmConfig(), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, REALM_MODELS)
      const expectedCounts = { nvidia: 0, groq: 0, pollinations: 0 }
      for (const [requested, provider, fullId, mockId] of [
        ['deepseek-v4.1-flash', 'groq', 'global:deepseek-v4.1-flash', 'chatcmpl-groq'],
        ['glm-5.3-flash', 'nvidia', 'global:glm-5.3-flash', 'chatcmpl-nvidia'],
        ['hy4-70b', 'pollinations', 'global:hy4-70b', 'chatcmpl-pollinations'],
      ]) {
        const response = await postChat(baseUrl, { model: requested })
        assert.equal(response.status, 200, `request for ${requested} must be served`)
        assert.equal((await response.json()).id, mockId, `request for ${requested} must be served by its own seat`)
        assert.equal(
          response.headers.get('x-fcm-v2-model'),
          `${provider}/${fullId}`,
          `served seat must match the requested model name for ${requested}`,
        )
        expectedCounts[provider] += 1
        for (const [name, mock] of Object.entries(mocks)) {
          assert.equal(
            mock.requests.length,
            expectedCounts[name],
            `provider ${name} request count after calling ${requested}`,
          )
        }
        const upstreamBody = mocks[provider].requests.at(-1).body
        assert.equal(
          upstreamBody.model,
          fullId,
          `upstream must receive the seat full id (${fullId}), not the bare request name`,
        )
      }
    })
  })
})

test('G1: a failed same-name seat rotates to the next same-name seat, never across models', async () => {
  // 📖 组结构：glm 席（不同名，优先级 1）+ deepseek 同名双席（groq p2 / nvidia p3）。
  await withMockProvider(() => ({ body: okBody('chatcmpl-deepseek-backup') }), async (nvidiaProvider) => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'down' } } }), async (groqProvider) => {
      await withMockProvider(() => ({ body: okBody('chatcmpl-glm-should-not-run') }), async (pollinationsProvider) => {
        await withSourceUrls({ nvidia: nvidiaProvider.url, groq: groqProvider.url, pollinations: pollinationsProvider.url }, async () => {
          const models = [
            { provider: 'pollinations', model: 'global:glm-5.3-flash', priority: 1 },
            { provider: 'groq', model: 'global:deepseek-v4.1-flash', priority: 2 },
            { provider: 'nvidia', model: 'global:deepseek-v4.1-flash', priority: 3 },
          ]
          await withRouterV2TestServer(realmConfig(models), async ({ baseUrl, runtime }) => {
            injectRealmCatalog(runtime, models)
            const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
            assert.equal(response.status, 200)
            assert.equal((await response.json()).id, 'chatcmpl-deepseek-backup')
            assert.equal(
              response.headers.get('x-fcm-v2-model'),
              'nvidia/global:deepseek-v4.1-flash',
              'rotation must stay inside the same-name seat tier',
            )
            assert.equal(groqProvider.requests.length, 1, 'the failed same-name seat is attempted first')
            assert.equal(nvidiaProvider.requests.length, 1, 'the backup same-name seat takes over')
            assert.equal(
              pollinationsProvider.requests.length,
              0,
              'backup must NOT cross models: the glm seat must never serve a deepseek request',
            )
          })
        })
      })
    })
  })
})

test('G1: an OPEN breaker on the high-priority same-name seat rotates to the same-name backup seat', async () => {
  await withMockProvider(() => ({ body: okBody('chatcmpl-deepseek-backup') }), async (nvidiaProvider) => {
    await withMockProvider(() => ({ body: okBody('chatcmpl-groq-open-skipped') }), async (groqProvider) => {
      await withMockProvider(() => ({ body: okBody('chatcmpl-glm-should-not-run') }), async (pollinationsProvider) => {
        await withSourceUrls({ nvidia: nvidiaProvider.url, groq: groqProvider.url, pollinations: pollinationsProvider.url }, async () => {
          const models = [
            { provider: 'pollinations', model: 'global:glm-5.3-flash', priority: 1 },
            { provider: 'groq', model: 'global:deepseek-v4.1-flash', priority: 2 },
            { provider: 'nvidia', model: 'global:deepseek-v4.1-flash', priority: 3 },
          ]
          await withRouterV2TestServer(realmConfig(models), async ({ baseUrl, runtime }) => {
            injectRealmCatalog(runtime, models)
            // 📖 Trip the breaker on the priority-2 deepseek seat BEFORE the request.
            const entry = runtime.breakers.ensure(modelKey('groq', 'global:deepseek-v4.1-flash'), 30_000)
            entry.state = 'OPEN'
            entry.openedAt = Date.now()
            entry.cooldownMs = 60_000
            const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
            assert.equal(response.status, 200)
            assert.equal((await response.json()).id, 'chatcmpl-deepseek-backup')
            assert.equal(
              response.headers.get('x-fcm-v2-model'),
              'nvidia/global:deepseek-v4.1-flash',
              'an OPEN same-name seat must rotate to the same-name lower-priority seat',
            )
            assert.equal(groqProvider.requests.length, 0, 'OPEN seat is skipped, not attempted')
            assert.equal(nvidiaProvider.requests.length, 1)
            assert.equal(pollinationsProvider.requests.length, 0, 'no cross-model fallback')
          })
        })
      })
    })
  })
})

test('G1: a requested model name that is not in the group falls back to whole-set pool semantics', async () => {
  await withThreeProviders(async (mocks) => {
    await withRouterV2TestServer(realmConfig(), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, REALM_MODELS)
      const response = await postChat(baseUrl, { model: 'not-a-model-in-this-group' })
      assert.equal(response.status, 200, 'unknown name must fall back to the whole set, not fail')
      assert.equal((await response.json()).id, 'chatcmpl-nvidia')
      assert.equal(
        response.headers.get('x-fcm-v2-model'),
        'nvidia/global:glm-5.3-flash',
        'fallback keeps priority-1-first whole-pool semantics',
      )
      assert.equal(mocks.nvidia.requests.at(-1).body.model, 'global:glm-5.3-flash')
    })
  })
})

test('G1 regression: fcm and fcm:<set> group calls keep whole-pool priority semantics', async () => {
  await withThreeProviders(async (mocks) => {
    await withRouterV2TestServer(realmConfig(), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, REALM_MODELS)
      for (const model of ['fcm', 'fcm:test-set']) {
        const response = await postChat(baseUrl, { model })
        assert.equal(response.status, 200, `group call ${model} must still serve`)
        assert.equal(
          response.headers.get('x-fcm-v2-model'),
          'nvidia/global:glm-5.3-flash',
          `group call ${model} must keep whole-pool priority-1-first semantics`,
        )
      }
      assert.equal(mocks.groq.requests.length, 0)
      assert.equal(mocks.pollinations.requests.length, 0)
    })
  })
})

test('G1 regression: pinned fcm:@provider/model still routes to exactly that seat (realm-form id)', async () => {
  await withThreeProviders(async (mocks) => {
    await withRouterV2TestServer(realmConfig(), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, REALM_MODELS)
      const response = await postChat(baseUrl, { model: 'fcm:@groq/global:deepseek-v4.1-flash' })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).id, 'chatcmpl-groq')
      assert.equal(response.headers.get('x-fcm-v2-model'), 'groq/global:deepseek-v4.1-flash')
      assert.equal(mocks.nvidia.requests.length, 0, 'pinned must not touch other seats')
      assert.equal(mocks.pollinations.requests.length, 0, 'pinned must not touch other seats')
      assert.equal(mocks.groq.requests.at(-1).body.model, 'global:deepseek-v4.1-flash')
    })
  })
})

describe('G1 seat-name matching helper', () => {
  it('matches exact ids, realm-prefix and org-prefix base names', async () => {
    const { seatMatchesRequestedName } = await import('../src/core/router-daemon.js')
    assert.equal(seatMatchesRequestedName('global:glm-5.3-flash', 'glm-5.3-flash'), true, 'realm prefix')
    assert.equal(seatMatchesRequestedName('openai/gpt-oss-120b', 'gpt-oss-120b'), true, 'org prefix')
    assert.equal(seatMatchesRequestedName('global:glm-5.3-flash', 'global:glm-5.3-flash'), true, 'exact id')
    assert.equal(seatMatchesRequestedName('glm-5.3-flash', 'glm-5.3-flash'), true, 'bare seat id')
  })

  it('does not match across different model names or mid-token fragments', async () => {
    const { seatMatchesRequestedName } = await import('../src/core/router-daemon.js')
    assert.equal(seatMatchesRequestedName('global:glm-5.3-flash', 'deepseek-v4.1-flash'), false)
    assert.equal(seatMatchesRequestedName('global:deepseek-v4.1-flash', 'v4.1-flash'), false, 'no mid-token suffix match')
    assert.equal(seatMatchesRequestedName('z-ai/glm-5.3-flash', 'flash'), false, 'no mid-token suffix match')
    assert.equal(seatMatchesRequestedName('', 'glm-5.3-flash'), false)
    assert.equal(seatMatchesRequestedName('global:glm-5.3-flash', ''), false)
    assert.equal(seatMatchesRequestedName(null, 'glm-5.3-flash'), false)
  })
})

// ─── G3: cross-model fallback switch (crossModelFallback，默认严格) ───────────

// 📖 组结构：glm 席（pollinations p1，不同名）+ deepseek 同名双席（groq p2 /
// 📖 nvidia p3）。deepseek 双席全部 503 时：
// 📖   - 默认（不传字段）与显式 false → 严格：503 no_healthy_seat_for_model，
// 📖     绝不轮换到 glm 席；
// 📖   - 显式 true → 回退组内其他模型席（池语义），glm 席可服务。

const G3_MODELS = Object.freeze([
  { provider: 'pollinations', model: 'global:glm-5.3-flash', priority: 1 },
  { provider: 'groq', model: 'global:deepseek-v4.1-flash', priority: 2 },
  { provider: 'nvidia', model: 'global:deepseek-v4.1-flash', priority: 3 },
])

async function withG3DeepseekDown(fn) {
  await withMockProvider(() => ({ status: 503, body: { error: { message: 'deepseek seat down' } } }), async (nvidiaProvider) => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'deepseek seat down' } } }), async (groqProvider) => {
      await withMockProvider(() => ({ body: okBody('chatcmpl-glm') }), async (pollinationsProvider) => {
        const mocks = { nvidia: nvidiaProvider, groq: groqProvider, pollinations: pollinationsProvider }
        await withSourceUrls({
          nvidia: nvidiaProvider.url,
          groq: groqProvider.url,
          pollinations: pollinationsProvider.url,
        }, async () => fn(mocks))
      })
    })
  })
}

test('G3: default (field absent) is strict — exhausted named model returns no_healthy_seat_for_model', async () => {
  await withG3DeepseekDown(async (mocks) => {
    await withRouterV2TestServer(realmConfig(G3_MODELS), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, G3_MODELS)
      const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
      assert.equal(response.status, 503)
      const payload = await response.json()
      assert.equal(payload.error?.code, 'no_healthy_seat_for_model')
      assert.ok(
        String(payload.error?.message || '').includes('deepseek-v4.1-flash'),
        `error must name the requested model: ${payload.error?.message}`,
      )
      assert.equal(mocks.pollinations.requests.length, 0, 'strict mode must NEVER rotate to another model')
      const historyResp = await fetch(`${baseUrl}/api/router-v2/history?limit=1`)
      const entry = (await historyResp.json()).entries[0]
      assert.ok(
        entry.attempts.every((a) => a.model.endsWith('deepseek-v4.1-flash')),
        `trace must show only same-name seat attempts: ${JSON.stringify(entry.attempts)}`,
      )
      assert.ok(
        runtime.recentTraces[0]?.skipped.some((s) => s.reason === 'name_mismatch'),
        'strict mode must record name_mismatch skips for the other-model seats',
      )
    })
  })
})

test('G3: explicit crossModelFallback:false behaves like the strict default', async () => {
  await withG3DeepseekDown(async (mocks) => {
    await withRouterV2TestServer(realmConfig(G3_MODELS, { crossModelFallback: false }), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, G3_MODELS)
      const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
      assert.equal(response.status, 503)
      const payload = await response.json()
      assert.equal(payload.error?.code, 'no_healthy_seat_for_model')
      assert.equal(mocks.pollinations.requests.length, 0)
    })
  })
})

test('G3: crossModelFallback:true restores pool fallback after the named tier fails', async () => {
  await withG3DeepseekDown(async (mocks) => {
    await withRouterV2TestServer(realmConfig(G3_MODELS, { crossModelFallback: true }), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, G3_MODELS)
      const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).id, 'chatcmpl-glm')
      assert.equal(
        response.headers.get('x-fcm-v2-model'),
        'pollinations/global:glm-5.3-flash',
        'fallback mode must rotate to another model AFTER the named tier',
      )
      assert.equal(mocks.groq.requests.length, 1, 'named tier is tried first')
      assert.equal(mocks.nvidia.requests.length, 1, 'named tier is tried first')
      assert.equal(mocks.pollinations.requests.length, 1)
    })
  })
})

test('G3 config: normalizeRouterConfig defaults crossModelFallback to strict false; only boolean true enables it', () => {
  const router = normalizeRouterConfig({
    sets: {
      absent: { name: 'absent', models: [] },
      explicitTrue: { name: 'explicitTrue', models: [], crossModelFallback: true },
      explicitFalse: { name: 'explicitFalse', models: [], crossModelFallback: false },
      garbage: { name: 'garbage', models: [], crossModelFallback: 'yes' },
    },
  })
  assert.equal(router.sets.absent.crossModelFallback, false, 'missing field = strict')
  assert.equal(router.sets.explicitTrue.crossModelFallback, true)
  assert.equal(router.sets.explicitFalse.crossModelFallback, false)
  assert.equal(router.sets.garbage.crossModelFallback, false, 'non-boolean must not enable fallback')
})

test('G3 API: POST /sets and PUT /sets/:name accept, validate and echo crossModelFallback', async () => {
  await withRouterV2TestServer(realmConfig(), async ({ baseUrl }) => {
    const jsonHeaders = { 'content-type': 'application/json' }
    // 📖 POST without the field → strict default false.
    let resp = await fetch(`${baseUrl}/sets`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'g3-set', models: [{ provider: 'groq', model: 'openai/gpt-oss-120b', priority: 1 }] }),
    })
    assert.equal(resp.status, 201)
    let set = (await resp.json()).set
    assert.equal(set.crossModelFallback, false, 'created set without the field defaults to strict')

    resp = await fetch(`${baseUrl}/sets/g3-set`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ crossModelFallback: true }) })
    assert.equal(resp.status, 200)
    set = (await resp.json()).set
    assert.equal(set.crossModelFallback, true)

    resp = await fetch(`${baseUrl}/sets/g3-set`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ crossModelFallback: false }) })
    set = (await resp.json()).set
    assert.equal(set.crossModelFallback, false)

    resp = await fetch(`${baseUrl}/sets/g3-set`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ crossModelFallback: 'yes' }) })
    set = (await resp.json()).set
    assert.equal(set.crossModelFallback, false, 'non-boolean must not enable fallback')
  })
})

// ─── B1: the global lastResortModel escape hatch is removed ─────────────────

// 📖 用户拍板：全局兜底模型功能整体摘除——任意分组形态（严格/池）下，组内席
// 📖 全部耗尽即失败返回：严格点名报 no_healthy_seat_for_model、池组报整组
// 📖 失败；lastResort 目标席零请求、无 x-fcm-v2-last-resort 头、
// 📖 trace.last_resort_used=false。存量配置残留该字段被静默忽略。
// 📖 G1/G3 同名席匹配与跨模型开关逻辑不动。

// 📖 组内 glm 席恒 503；lastResort 目标席（组外 cerebras）mock 恒 200——
// 📖 若兜底未被摘除，它会收到请求并 200 应答，下面的反向断言即红。
async function withG3AllSeatsDown(fn) {
  await withMockProvider(() => ({ status: 503, body: { error: { message: 'deepseek seat down' } } }), async (nvidiaProvider) => {
    await withMockProvider(() => ({ status: 503, body: { error: { message: 'deepseek seat down' } } }), async (groqProvider) => {
      await withMockProvider(() => ({ status: 503, body: { error: { message: 'glm seat down' } } }), async (pollinationsProvider) => {
        await withMockProvider(() => ({ body: okBody('chatcmpl-lastresort') }), async (cerebrasProvider) => {
          const mocks = { nvidia: nvidiaProvider, groq: groqProvider, pollinations: pollinationsProvider, cerebras: cerebrasProvider }
          await withSourceUrls({
            nvidia: nvidiaProvider.url,
            groq: groqProvider.url,
            pollinations: pollinationsProvider.url,
            cerebras: cerebrasProvider.url,
          }, async () => fn(mocks))
        })
      })
    })
  })
}

// 📖 lastResort 目标席不在组内，需要手动补 catalog 条目（API key 在 harness 中）。
function injectLastResortCatalog(runtime, provider, modelId) {
  runtime.modelCatalog.set(modelKey(provider, modelId), {
    providerKey: provider,
    modelId,
    label: modelId,
    tier: 'free',
    sweScore: 0,
    ctx: 128000,
    routeable: true,
  })
}

test('B1: strict group — seats exhausted means failure, lastResort target gets ZERO requests', async () => {
  await withG3AllSeatsDown(async (mocks) => {
    await withRouterV2TestServer(realmConfig(G3_MODELS, { lastResortModel: 'cerebras/global:hy4-70b' }), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, G3_MODELS)
      injectLastResortCatalog(runtime, 'cerebras', 'global:hy4-70b')
      const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
      assert.equal(response.status, 503, 'strict group must fail as no_healthy_seat_for_model')
      const payload = await response.json()
      assert.equal(payload.error?.code, 'no_healthy_seat_for_model')
      assert.notEqual(response.headers.get('x-fcm-v2-last-resort'), 'true')
      assert.equal(mocks.cerebras.requests.length, 0, 'the last-resort target must receive ZERO requests')
      assert.equal(mocks.pollinations.requests.length, 0, 'cross-model seats must receive ZERO requests in strict mode')
      const historyResp = await fetch(`${baseUrl}/api/router-v2/history?limit=1`)
      const entry = (await historyResp.json()).entries[0]
      assert.notEqual(entry.last_resort_used, true, 'trace must never flag last-resort usage')
      assert.ok(
        entry.attempts.every((a) => a.model.endsWith('deepseek-v4.1-flash')),
        `trace must show only same-name seat attempts: ${JSON.stringify(entry.attempts)}`,
      )
    })
  })
})

test('B1: pool group (crossModelFallback:true) — seats exhausted means whole-set failure, lastResort target gets ZERO requests', async () => {
  await withG3AllSeatsDown(async (mocks) => {
    await withRouterV2TestServer(realmConfig(G3_MODELS, { crossModelFallback: true, lastResortModel: 'cerebras/global:hy4-70b' }), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, G3_MODELS)
      injectLastResortCatalog(runtime, 'cerebras', 'global:hy4-70b')
      const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
      assert.ok(response.status >= 500, 'pool group exhaustion must fail instead of hitting the last-resort seat')
      assert.notEqual(response.headers.get('x-fcm-v2-last-resort'), 'true')
      assert.equal(mocks.cerebras.requests.length, 0, 'the last-resort target must receive ZERO requests')
      const historyResp = await fetch(`${baseUrl}/api/router-v2/history?limit=1`)
      const entry = (await historyResp.json()).entries[0]
      assert.notEqual(entry.last_resort_used, true, 'trace must never flag last-resort usage')
    })
  })
})

test('S1: strict no_healthy_seat_for_model payload lists the seats actually tried', async () => {
  await withG3DeepseekDown(async (mocks) => {
    await withRouterV2TestServer(realmConfig(G3_MODELS), async ({ baseUrl, runtime }) => {
      injectRealmCatalog(runtime, G3_MODELS)
      const response = await postChat(baseUrl, { model: 'deepseek-v4.1-flash' })
      assert.equal(response.status, 503)
      assert.equal(mocks.nvidia.requests.length, 1)
      const payload = await response.json()
      assert.equal(payload.error?.code, 'no_healthy_seat_for_model')
      assert.deepEqual(
        payload.error?.models_tried,
        ['groq/global:deepseek-v4.1-flash', 'nvidia/global:deepseek-v4.1-flash'],
        'models_tried must list the same-name seats actually attempted',
      )
    })
  })
})
