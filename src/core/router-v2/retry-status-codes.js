/**
 * @file retry-status-codes.js
 * @description Single source of truth for the engine-wide retryable HTTP
 * status set (S2 fix): previously `router-daemon.js` and the Gemini native
 * passthrough each kept a private mirror that could drift apart. Both import
 * from here; the daemon re-exports the binding so its public API is stable.
 */

export const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504, 529])
