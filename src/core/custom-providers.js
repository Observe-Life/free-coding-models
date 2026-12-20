/**
 * @file custom-providers.js
 * @description Merge user-defined OpenAI-compatible providers into the live catalog (issue #197).
 *
 * @description
 *   The provider catalog lives in sources.js as static ES module exports
 *   (`sources` map + flat `MODELS` array) consumed by 13+ modules through
 *   static imports: the TUI, the router daemon, tool sync writers (OpenCode,
 *   Kilo, ...), analysis, and the endpoint installer. Instead of refactoring
 *   every consumer, this module MUTATES the exported objects at startup:
 *   ES module bindings are live, so adding keys to `sources`, pushing into
 *   `MODELS`, and extending the metadata maps makes custom providers appear
 *   on every surface (TUI, Web Dashboard, Smart Router, tool configs) with
 *   zero changes to consumer code.
 *
 *   The merge is idempotent: re-running it (config reload, daemon tick)
 *   first removes everything it previously added, then re-applies the
 *   current config. Custom entries are tagged `custom: true` on the source
 *   object so surfaces can distinguish them from the shipped catalog.
 *
 *   Key resolution for custom providers (see getApiKey in config.js):
 *     env var named by `envVar`  >  config.apiKeys[key]  >  `apiKey` field
 *   so a key typed in the Settings UI beats the bootstrap value declared in
 *   the config file, and both beat nothing.
 *
 * 🎯 Features:
 *   - applies normalized customProviders from ~/.free-coding-models.json
 *   - derives a key-test endpoint (GET <base>/models) for OpenAI-compatible urls
 *   - marks keyless endpoints noKeyNeeded so "configured only" hiding keeps them visible
 *   - provider color falls back to the theme accent (no palette entry needed)
 *
 * @functions
 *   → applyCustomProviders(config) — merge custom providers into the live catalog (idempotent)
 *   → getAppliedCustomProviderKeys() — keys currently merged into the catalog
 *   → deriveAuthEndpointFromChatUrl(url) — GET /models endpoint for a chat-completions url
 *   → deriveCustomEnvVarName(key) — deterministic FCM_CUSTOM_* env var name
 *
 * @exports applyCustomProviders, getAppliedCustomProviderKeys, deriveAuthEndpointFromChatUrl, deriveCustomEnvVarName
 *
 * @see sources.js — the static catalog being extended
 * @see src/core/utils.js — normalizeCustomProvidersSection (validation)
 * @see bin/free-coding-models.js, src/core/router-daemon.js — call sites
 */

import { sources, MODELS } from '../../sources.js'
import { createHash } from 'node:crypto'
import { PROVIDER_METADATA, ENV_VAR_NAMES } from './provider-metadata.js'
import { PROVIDER_AUTH_ENDPOINTS } from './provider-key-tester.js'
import { normalizeCustomProvidersSection } from './utils.js'

// 📖 Keys this process has merged into the catalog. Kept so re-applications
// 📖 can remove the previous wave first (idempotency: no duplicate MODELS rows,
// 📖 no stale providers surviving a config edit + reload).
const appliedKeys = new Set()

// 📖 The shipped catalog keys, snapshotted at module load (BEFORE any apply).
// 📖 Passed to the normalizer as the collision list: without the snapshot, a
// 📖 re-apply would see the previously merged custom keys inside `sources` and
// 📖 wrongly reject them as builtin collisions, silently dropping the wave.
const BUILTIN_PROVIDER_KEYS = Object.keys(sources)

/**
 * 📖 Derive a key-test endpoint from a chat-completions url.
 * "http://host:11434/v1/chat/completions" → GET "http://host:11434/v1/models".
 * Returns null when the url does not end with /chat/completions (the shape is
 * unexpected, the key tester falls back to its standard ping probe instead).
 *
 * @param {string} url
 * @returns {string|null}
 */
export function deriveAuthEndpointFromChatUrl(url) {
  if (typeof url !== 'string') return null
  const trimmed = url.replace(/\/+$/, '')
  if (!trimmed.endsWith('/chat/completions')) return null
  return `${trimmed.slice(0, -'/chat/completions'.length)}/models`
}

/**
 * 📖 Derive a deterministic env var name for a custom provider key:
 * "ollama-local" → "FCM_CUSTOM_OLLAMA_LOCAL". The FCM_CUSTOM_ prefix can
 * never collide with a built-in provider's env var. Used when the user did
 * not declare an envVar, so tool config writers (OpenCode, Kilo, ...) always
 * have a name to reference the key with ({env:FCM_CUSTOM_...}).
 *
 * @param {string} key
 * @returns {string}
 */
export function deriveCustomEnvVarName(key, takenNames = null) {
  const raw = String(key)
  const base = `FCM_CUSTOM_${raw.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
  const suffixFor = (salt) => createHash('sha256').update(salt, 'utf8').digest('hex').slice(0, 8).toUpperCase()
  // 📖 Review v2 F4: every non-ASCII character folds to `_`, so「工作助手」and
  // 「稳定免费」both produced FCM_CUSTOM_____ and two Chinese providers sharing
  // tool configs would collide on one env var. Any key containing non-ASCII
  // (or empty) input gets a short deterministic sha256 suffix instead; ASCII
  // keys keep their stable historical name byte-for-byte.
  let name
  if (!/^[\x20-\x7e]+$/.test(raw)) {
    name = `${base}${suffixFor(raw)}`
  } else {
    name = base
  }
  // 📖 Review v4 F7-R defect 2: astral (surrogate-pair) keys expand per UTF-16
  // 📖 code unit, so a 23+ emoji key produced a 65–99 char name that breaks
  // 📖 CUSTOM_ENV_VAR_RE's 64-char cap — and the cap must hold on EVERY branch,
  // 📖 not just the collision one. Truncate the stem and keep an 8-hex content
  // 📖 hash: two different keys' stems can fold equal (emoji → `_`), the hash
  // 📖 cannot (modulo sha256 collisions). 54 + 1 + 1 + 8 = 64.
  if (name.length > 64) {
    name = `${name.slice(0, 54)}_H${suffixFor(raw)}`
  }
  // 📖 Review v3 F7: a crafted ASCII key can SPELL another key's derived name
  // (`____82f23393` → FCM_CUSTOM_____82F23393, the name 工作助手 derives), and
  // ASCII keys folding to the same shape (`a b` vs `a_b`) collide too. When a
  // taken-name set is supplied, append a deterministic content-hash suffix
  // instead of silently sharing one env var.
  // 📖 Review v4 F7-R defect 1: the appended `_H<hash>` result was never
  // re-checked against the taken set — a crafted chain could make the suffixed
  // name land back on another key's name. Loop instead: every candidate is
  // re-checked, rehashing with an attempt counter on repeat collisions, until
  // unique — deterministic for a stable config key order, across restarts.
  if (takenNames && takenNames.has(name)) {
    for (let attempt = 0; ; attempt++) {
      const stem = name.length > 54 ? name.slice(0, 54) : name
      const candidate = `${stem}_H${suffixFor(attempt === 0 ? raw : `${raw}#${attempt}`)}`
      if (!takenNames.has(candidate)) return candidate
    }
  }
  return name
}

/**
 * 📖 getAppliedCustomProviderKeys: snapshot of the custom provider keys
 * currently merged into the live catalog (tests + diagnostics).
 *
 * @returns {string[]}
 */
export function getAppliedCustomProviderKeys() {
  return [...appliedKeys]
}

/**
 * 📖 applyCustomProviders: merge the config's customProviders section into the
 * live catalog (sources, MODELS, provider metadata, env var names, key-test
 * endpoints). Idempotent and synchronous; call right after loadConfig() in
 * every long-lived entrypoint (bin CLI, router daemon) BEFORE the first read
 * of the catalog.
 *
 * @param {object} [config] — config object returned by loadConfig()
 * @returns {{ applied: number, keys: string[] }}
 */
export function applyCustomProviders(config) {
  // 📖 Pass the built-in keys so a custom entry can never shadow the shipped
  // 📖 catalog (a user-defined "groq" is ignored, not merged).
  const customs = normalizeCustomProvidersSection(config?.customProviders, BUILTIN_PROVIDER_KEYS)

  // ── Step 1: remove the previous wave (idempotency) ──
  if (appliedKeys.size > 0) {
    for (const key of appliedKeys) {
      delete sources[key]
      delete PROVIDER_METADATA[key]
      delete ENV_VAR_NAMES[key]
      delete PROVIDER_AUTH_ENDPOINTS[key]
    }
    const stale = new Set(appliedKeys)
    let writeIndex = 0
    for (let i = 0; i < MODELS.length; i++) {
      if (!stale.has(MODELS[i][5])) MODELS[writeIndex++] = MODELS[i]
    }
    MODELS.length = writeIndex
    appliedKeys.clear()
  }

  // ── Step 2: apply the current wave ──
  // 📖 Review v3 F7: two-pass env var naming. Collect every name that is
  // already taken (built-ins + user-declared envVars of this wave), then
  // derive with collision-aware disambiguation, registering each name as it
  // is assigned so two keys can never share one env var — deterministically
  // across restarts (config key order is stable).
  const takenEnvVars = new Set(Object.keys(ENV_VAR_NAMES))
  for (const def of Object.values(customs)) {
    if (def.envVar) takenEnvVars.add(def.envVar)
  }
  for (const [key, def] of Object.entries(customs)) {
    sources[key] = {
      name: def.name,
      url: def.url,
      quota: def.quota,
      quotaCode: def.quotaCode,
      models: def.models,
      custom: true,
    }
    for (const model of def.models) {
      MODELS.push([model[0], model[1], model[2], model[3], model[4], key, null])
    }

    // 📖 A custom provider with no declared apiKey/envVar is treated as a
    // local keyless endpoint (Ollama, LM Studio, vLLM): noKeyNeeded keeps the
    // "configured only" filter from hiding models the user added on purpose.
    const needsKey = Boolean(def.apiKey || def.envVar)
    PROVIDER_METADATA[key] = {
      label: def.name,
      custom: true,
      ...(needsKey ? {} : { noKeyNeeded: true }),
      rateLimits: def.quota,
      detailedLimits: `${def.quota}\nCustom OpenAI-compatible endpoint defined in the customProviders section of the config file. Models, tiers and context windows are declared by you; latency and uptime are measured live like any other provider.`,
    }
    // 📖 Always register an env var name: tool config writers (OpenCode,
    // Kilo, endpoint installer) skip providers without one. User-declared
    // envVar wins; otherwise a deterministic FCM_CUSTOM_* name is derived,
    // disambiguated against every name already taken (review v3 F7).
    ENV_VAR_NAMES[key] = def.envVar || deriveCustomEnvVarName(key, takenEnvVars)
    takenEnvVars.add(ENV_VAR_NAMES[key])

    const authEndpoint = deriveAuthEndpointFromChatUrl(def.url)
    if (authEndpoint) {
      PROVIDER_AUTH_ENDPOINTS[key] = { url: authEndpoint, method: 'GET' }
    }

    appliedKeys.add(key)
  }

  return { applied: appliedKeys.size, keys: [...appliedKeys] }
}
