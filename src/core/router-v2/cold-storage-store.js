/**
 * @file cold-storage-store.js
 * @description Persisted cold-storage ledger for Router v2 seats.
 *
 * @details
 *   📖 规则（用户拍板，唯一准绳）：
 *   - 连续失败 3 次，或收到额度耗尽/服务被拉闸类失败 → 入冷藏。
 *   - 冷藏时长默认 24 小时，由调用方按全局/分组配置传入。
 *   - 冷藏期间所有调用一律跳过（跳过发生在路由层）。
 *   - 时间一到无条件自动归位（evaluate 惰性判定，无需定时器）。
 *   - 账本落盘为 JSON，容器重启不丢；每席记录入冷藏时间、原因、到期时间。
 *   - 探活失败同样计连败；探活成功不提前解除冷藏（入出只看时间）。
 *
 * @functions
 *   → new ColdStorageStore({ path, logger, now }) - Create + load persisted ledger
 *   → store.ensure(key) - Get or create a NORMAL entry
 *   → store.evaluate(key) - Lazily return an expired COLD entry to NORMAL
 *   → store.markFailure(key, params) - Apply a failure; may enter cold storage
 *   → store.markSuccess(key) - Reset streak while NORMAL; never ends COLD early
 *   → store.snapshot() / store.scheduleFlush() / store.flush()
 *
 * @exports ColdStorageStore, COLD_STORAGE_FAILURE_THRESHOLD, COLD_STORAGE_DEFAULT_DURATION_MS
 */

import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteJson, safeJsonParse } from '../shared-helpers.js'

const STATE_VERSION = 2
const FLUSH_DEBOUNCE_MS = 2000
// 📖 Entries untouched for 30 days are dropped so the file cannot grow forever.
const ENTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000

export const COLD_STORAGE_FAILURE_THRESHOLD = 3
export const COLD_STORAGE_DEFAULT_DURATION_MS = 24 * 60 * 60 * 1000

function defaultEntry() {
  return {
    state: 'NORMAL',
    consecutiveFailures: 0,
    coldSince: null,
    coldUntil: null,
    coldReason: null,
    lastError: null,
    authError: false,
    updatedAt: Date.now(),
  }
}

function sanitizeEntry(raw, now) {
  if (!raw || typeof raw !== 'object') return null
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
  if (now - updatedAt > ENTRY_TTL_MS) return null
  const coldUntil = Number.isFinite(raw.coldUntil) ? raw.coldUntil : null
  const coldSince = Number.isFinite(raw.coldSince) ? raw.coldSince : null
  const state = raw.state === 'COLD' && coldUntil != null ? 'COLD' : 'NORMAL'
  return {
    state,
    consecutiveFailures: Number.isFinite(raw.consecutiveFailures) ? Math.max(0, raw.consecutiveFailures) : 0,
    coldSince: state === 'COLD' ? coldSince : null,
    coldUntil: state === 'COLD' ? coldUntil : null,
    coldReason: state === 'COLD' && typeof raw.coldReason === 'string' ? raw.coldReason.slice(0, 300) : null,
    lastError: typeof raw.lastError === 'string' ? raw.lastError.slice(0, 300) : null,
    authError: raw.authError === true,
    updatedAt,
  }
}

export class ColdStorageStore {
  /**
   * @param {{ path: string, logger?: object, now?: () => number }} params
   *   `path` is the JSON ledger file; pass a per-test temp path to isolate.
   *   `now` is injectable so tests can advance the cold deadline deterministically.
   */
  constructor({ path, logger = null, now = () => Date.now() }) {
    this.path = path
    this.logger = logger
    this.now = now
    this.entries = new Map()
    this.dirty = false
    this.flushTimer = null
    this.load()
  }

  load() {
    try {
      if (!existsSync(this.path)) return
      const parsed = safeJsonParse(readFileSync(this.path, 'utf8'), null)
      if (!parsed || typeof parsed !== 'object') return
      const now = this.now()
      const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {}
      for (const [key, raw] of Object.entries(entries)) {
        const entry = sanitizeEntry(raw, now)
        if (entry) this.entries.set(key, entry)
      }
      this.logger?.debug?.(`Restored ${this.entries.size} persisted cold-storage entry(ies)`)
    } catch (error) {
      this.logger?.warn?.('Cold storage ledger load failed; starting fresh', { error: error?.message })
    }
  }

  ensure(key) {
    let entry = this.entries.get(key)
    if (!entry) {
      entry = defaultEntry()
      entry.updatedAt = this.now()
      this.entries.set(key, entry)
    }
    return entry
  }

  /**
   * 📖 到期无条件自动归位：惰性判定，路由打分/面板读取前调用，不需要定时器。
   */
  evaluate(key) {
    const entry = this.entries.get(key)
    if (!entry || entry.state !== 'COLD') return entry
    if (entry.coldUntil != null && this.now() >= entry.coldUntil) {
      entry.state = 'NORMAL'
      entry.consecutiveFailures = 0
      entry.coldSince = null
      entry.coldUntil = null
      entry.coldReason = null
      // 📖 归位即一切恢复正常：冷藏期内探活写入的 authError 伴随态一并清除，
      // 📖 归位后该席立即可路由，不依赖下一次探活先成功。
      entry.authError = false
      entry.updatedAt = this.now()
      this.dirty = true
      this.scheduleFlush()
    }
    return entry
  }

  /**
   * 📖 Apply a failure to a seat.
   * @returns {{ state: string, enteredCold: boolean, coldUntil: number|null }}
   */
  markFailure(key, {
    detail = 'unknown',
    immediate = false,
    durationMs = COLD_STORAGE_DEFAULT_DURATION_MS,
    failureThreshold = COLD_STORAGE_FAILURE_THRESHOLD,
    authError = false,
  } = {}) {
    const entry = this.ensure(key)
    const now = this.now()
    if (authError) {
      // 📖 Dead key is a configuration issue, not a cold-storage cause.
      entry.authError = true
      entry.lastError = detail
      entry.updatedAt = now
      this.dirty = true
      this.scheduleFlush()
      return { state: entry.state, enteredCold: false, coldUntil: entry.coldUntil }
    }
    entry.authError = false
    entry.consecutiveFailures += 1
    entry.lastError = detail
    entry.updatedAt = now

    // 📖 Already cold: probe failures still count in the ledger, but the
    // cold deadline is never moved — exit is time-only.
    if (entry.state === 'COLD') {
      this.dirty = true
      this.scheduleFlush()
      return { state: entry.state, enteredCold: false, coldUntil: entry.coldUntil }
    }

    const safeDuration = Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : COLD_STORAGE_DEFAULT_DURATION_MS
    let enteredCold = false
    if (immediate || entry.consecutiveFailures >= failureThreshold) {
      entry.state = 'COLD'
      entry.coldSince = now
      entry.coldUntil = now + safeDuration
      entry.coldReason = detail
      enteredCold = true
    }
    this.dirty = true
    this.scheduleFlush()
    return { state: entry.state, enteredCold, coldUntil: entry.coldUntil }
  }

  /**
   * 📖 A success resets the consecutive streak while NORMAL. A COLD seat is
   * never released early: only the clock decides when it returns.
   */
  markSuccess(key) {
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.state === 'COLD') return
    const changed = entry.consecutiveFailures > 0 || entry.authError || entry.lastError !== null
    entry.consecutiveFailures = 0
    entry.lastError = null
    entry.authError = false
    entry.updatedAt = this.now()
    if (changed) {
      this.dirty = true
      this.scheduleFlush()
    }
  }

  setFlag(key, flag, value) {
    const entry = this.entries.get(key)
    if (!entry) return
    entry[flag] = value
    entry.updatedAt = this.now()
    this.dirty = true
    this.scheduleFlush()
  }

  get(key) {
    return this.entries.get(key) || null
  }

  delete(key) {
    if (this.entries.delete(key)) {
      this.dirty = true
      this.scheduleFlush()
    }
  }

  /**
   * 📖 Plain-object projection used by /stats, dashboards and persistence.
   */
  snapshot() {
    const out = {}
    for (const [key, entry] of this.entries.entries()) {
      out[key] = {
        state: entry.state,
        consecutiveFailures: entry.consecutiveFailures,
        coldSince: entry.coldSince,
        coldUntil: entry.coldUntil,
        coldReason: entry.coldReason,
        lastError: entry.lastError,
        authError: entry.authError,
      }
    }
    return out
  }

  scheduleFlush() {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, FLUSH_DEBOUNCE_MS)
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref()
  }

  flush() {
    if (!this.dirty) return
    try {
      const payload = { version: STATE_VERSION, saved_at: new Date(this.now()).toISOString(), entries: this.snapshot() }
      atomicWriteJson(this.path, payload, 0o600)
      this.dirty = false
    } catch (error) {
      this.logger?.warn?.('Cold storage ledger write failed', { error: error?.message })
    }
  }
}
