/**
 * Retry policy for paid steps. A dropped connection must never throw away a
 * result that was already billed, so transient codes, attempt counts and delays
 * live in one table instead of one function per tool.
 *
 * @module dsh-qwen-image/retry
 */

import { IMAGE_RETRY_DELAY_MS, MAX_IMAGE_ATTEMPTS, MAX_RETRY_DELAY_MS, MAX_VIDEO_DOWNLOAD_ATTEMPTS } from './config.js'
import { isAbortError, sleep } from './util.js'

/** Whether one failure is worth retrying: a dropped connection, a 429, or a provider 5xx. */
export function isTransient(error, retry) {
  if (error?.code === retry.networkCode) return true
  if (!retry.codes.includes(error?.code)) return false
  return error.status === 429 || (Number.isInteger(error.status) && error.status >= 500)
}

/** Wait before one retry: a Retry-After hint wins, otherwise a bounded backoff. */
export function retryDelay(error, ms) {
  const hinted = Number(error?.retryAfterMs)
  if (Number.isFinite(hinted) && hinted > 0) return Math.min(hinted, MAX_RETRY_DELAY_MS)
  return Math.min(ms, MAX_RETRY_DELAY_MS)
}

/**
 * Run one paid step with bounded retries. A dropped connection must never throw
 * away a result that was already billed, so retryable failures are retried here
 * instead of reaching the model; cancellation still wins because the wait
 * honours the signal.
 */
export async function withRetry(run, signal, retry) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (isAbortError(error) || !isTransient(error, retry) || attempt >= retry.attempts) throw error
      await sleep(retryDelay(error, retry.delay(attempt)), signal)
    }
  }
}

/** Retry rules per paid or polled step: transient codes, attempts, and the wait before each retry. */
export const IMAGE_RETRY = {
  networkCode: 'QWEN_IMAGE_NETWORK',
  codes: ['QWEN_IMAGE_REQUEST_FAILED', 'QWEN_IMAGE_DOWNLOAD_FAILED'],
  attempts: MAX_IMAGE_ATTEMPTS,
  delay: (attempt) => IMAGE_RETRY_DELAY_MS * 2 ** (attempt - 1),
}
export const VIDEO_DOWNLOAD_RETRY = {
  networkCode: 'QWEN_VIDEO_NETWORK',
  codes: ['QWEN_VIDEO_DOWNLOAD_FAILED'],
  attempts: MAX_VIDEO_DOWNLOAD_ATTEMPTS,
  delay: () => IMAGE_RETRY_DELAY_MS * 2,
}
export const QUERY_RETRY = {
  networkCode: 'QWEN_VIDEO_NETWORK',
  codes: ['QWEN_VIDEO_QUERY_FAILED'],
}
