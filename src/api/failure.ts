/**
 * CNB failure vocabulary: one error type, and the two mappings the contract needs.
 *
 * Reads and writes have different contract vocabularies (`ForgeFailure` has `not-found`/`unsupported`,
 * `ForgeActionFailure` has `failed`/`unknown`), so classification takes the path in question. A write-path
 * 403 keeps the server's own text under `failed`, because CNB uses it for "you cannot approve your own
 * merge request", which is not a credential problem.
 */

import type { ForgeActionFailure, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'

import type { CnbErrorBody } from './types.js'

/** Codes a transport error can carry: the read vocabulary, plus `failed` for a refused write. */
export type CnbErrorCode = ForgeFailure['code'] | 'failed'

/** Which contract vocabulary a failure will be reported in. */
export type CnbFailureMode = 'read' | 'write'

/** The error every `CnbApi` method rejects with, so the provider maps one type instead of HTTP details. */
export class CnbApiError extends Error {
  /** Contract code the provider reports. */
  readonly code: CnbErrorCode
  /** HTTP status, when the host answered. */
  readonly status: number | undefined
  /** CNB `errcode`, when the host answered with one. */
  readonly errcode: number | undefined
  /** CNB `errmsg` verbatim, when the host answered with one. */
  readonly errmsg: string | undefined

  constructor(
    code: CnbErrorCode,
    message: string,
    details: { readonly status?: number; readonly errcode?: number; readonly errmsg?: string } = {},
  ) {
    super(message)
    this.name = 'CnbApiError'
    this.code = code
    this.status = details.status
    this.errcode = details.errcode
    this.errmsg = details.errmsg
  }
}

/** Phrases with which CNB or an upstream proxy says "you are being rate limited". */
const RATE_LIMIT = /rate[\s_-]?limit|too many requests|请求(?:过于|太)频繁/i

/** Phrases with which a host refuses a body for its size. */
const TOO_LARGE = /too[\s_-]?large|response too large|body too large|请求体过大|响应过大/i

/**
 * Classify an HTTP answer as the error the transport will throw.
 *
 * @param status HTTP status.
 * @param body parsed `{errcode,errmsg}` when the host sent one.
 * @param mode read vocabulary or write vocabulary.
 * @returns the error to throw.
 */
export function httpFailure(
  status: number,
  body: CnbErrorBody | undefined,
  mode: CnbFailureMode,
): CnbApiError {
  const serverText = body?.errmsg?.trim()
  const message = serverText === undefined || serverText.length === 0
    ? `CNB request failed with HTTP ${status}`
    : serverText
  // `exactOptionalPropertyTypes`: omit absent fields instead of writing undefined into them.
  const details = {
    status,
    ...(body?.errcode === undefined ? {} : { errcode: body.errcode }),
    ...(body?.errmsg === undefined ? {} : { errmsg: body.errmsg }),
  }
  const write = mode === 'write'

  if (status === 401) return new CnbApiError('unauthenticated', message, details)
  // 403 on a write is a capability refusal, not a rejected credential: preserve CNB's wording.
  if (status === 403) return new CnbApiError(write ? 'failed' : 'unauthenticated', message, details)
  if (status === 404) return new CnbApiError(write ? 'failed' : 'not-found', message, details)
  if (status === 429 || RATE_LIMIT.test(message)) {
    return new CnbApiError(write ? 'failed' : 'rate-limited', message, details)
  }
  if (status === 413 || TOO_LARGE.test(message)) {
    return new CnbApiError(write ? 'failed' : 'too-large', message, details)
  }
  if (status === 408 || status === 504) {
    return new CnbApiError(write ? 'failed' : 'unavailable', message, details)
  }

  // Unknown status or errcode: the contract has no better read code than unavailable.
  return new CnbApiError(write ? 'failed' : 'unavailable', message, details)
}

const ABORT_NAMES = new Set(['AbortError', 'TimeoutError'])

/** Whether an unknown value is an abort-shaped DOMException or Error. */
export function isAbortLike(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return typeof name === 'string' && ABORT_NAMES.has(name)
}

/** A one-line message from any thrown value, never `[object Object]`. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error.trim()
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * Turn any thrown value into a read failure. A `CnbApiError` keeps its code; a `failed` write code becomes
 * `unavailable`, because `ForgeFailure` has no `failed`.
 */
export function asForgeFailure(error: unknown): ForgeFailure {
  if (error instanceof CnbApiError) {
    return { code: error.code === 'failed' ? 'unavailable' : error.code, message: error.message }
  }
  return { code: 'unavailable', message: messageOf(error) }
}

/**
 * Turn any thrown value into an action failure. `unauthenticated` survives; every other transport outcome
 * is `failed`, because an action failure has no `not-found`/`unsupported`/`rate-limited`/`too-large`.
 */
export function asActionFailure(error: unknown): ForgeActionFailure {
  if (error instanceof CnbApiError && error.code === 'unauthenticated') {
    return { code: 'unauthenticated', message: error.message }
  }
  return { code: 'failed', message: messageOf(error) }
}
