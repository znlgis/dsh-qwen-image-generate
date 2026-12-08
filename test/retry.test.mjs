/**
 * Unit tests for the retry policy: which codes are transient, how a wait is
 * clamped, and when `withRetry` gives up. The table is shared by the image and
 * video paths, so a mistake here would either drop a paid result or retry a
 * request that can never succeed.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  IMAGE_RETRY,
  QUERY_RETRY,
  VIDEO_DOWNLOAD_RETRY,
  isTransient,
  retryDelay,
  withRetry,
} from '../src/retry.js'
import { IMAGE_RETRY_DELAY_MS, MAX_IMAGE_ATTEMPTS, MAX_RETRY_DELAY_MS, MAX_VIDEO_DOWNLOAD_ATTEMPTS } from '../src/config.js'

/** A policy whose backoff is zero, so a test never waits on a real timer. */
const instant = (overrides = {}) => ({ attempts: 3, delay: () => 0, codes: [], networkCode: 'NET', ...overrides })
const coded = (code, status) => Object.assign(new Error(code), { code, status })

test('a dropped connection is transient for every policy', () => {
  for (const policy of [IMAGE_RETRY, VIDEO_DOWNLOAD_RETRY, QUERY_RETRY]) {
    assert.equal(isTransient(coded(policy.networkCode), policy), true, policy.networkCode)
  }
})

test('an unrelated code is never transient, whatever its status', () => {
  for (const policy of [IMAGE_RETRY, VIDEO_DOWNLOAD_RETRY, QUERY_RETRY]) {
    assert.equal(isTransient(coded('SOMETHING_ELSE', 503), policy), false)
    assert.equal(isTransient(coded(undefined, 503), policy), false)
    assert.equal(isTransient({}, policy), false)
  }
})

test('a listed code is transient only for a rate limit or a provider failure', () => {
  assert.equal(isTransient(coded('QWEN_IMAGE_REQUEST_FAILED', 429), IMAGE_RETRY), true)
  assert.equal(isTransient(coded('QWEN_IMAGE_REQUEST_FAILED', 503), IMAGE_RETRY), true)
  assert.equal(isTransient(coded('QWEN_IMAGE_DOWNLOAD_FAILED', 500), IMAGE_RETRY), true)
  assert.equal(isTransient(coded('QWEN_IMAGE_REQUEST_FAILED', 404), IMAGE_RETRY), false)
  assert.equal(isTransient(coded('QWEN_IMAGE_REQUEST_FAILED', 400), IMAGE_RETRY), false)
  assert.equal(isTransient(coded('QWEN_IMAGE_REQUEST_FAILED'), IMAGE_RETRY), false)
  // A non-integer status (a string straight off a header) is not a 5xx.
  assert.equal(isTransient(coded('QWEN_IMAGE_REQUEST_FAILED', '503'), IMAGE_RETRY), false)
})

test('the query and download policies accept only their own code', () => {
  assert.equal(isTransient(coded('QWEN_VIDEO_QUERY_FAILED', 500), QUERY_RETRY), true)
  assert.equal(isTransient(coded('QWEN_VIDEO_DOWNLOAD_FAILED', 500), QUERY_RETRY), false)
  assert.equal(isTransient(coded('QWEN_VIDEO_DOWNLOAD_FAILED', 500), VIDEO_DOWNLOAD_RETRY), true)
  assert.equal(isTransient(coded('QWEN_VIDEO_QUERY_FAILED', 500), VIDEO_DOWNLOAD_RETRY), false)
})

test('a Retry-After hint replaces the backoff and is clamped', () => {
  assert.equal(retryDelay(Object.assign(new Error('x'), { retryAfterMs: 1500 }), 800), 1500)
  assert.equal(retryDelay(Object.assign(new Error('x'), { retryAfterMs: 10 * 60_000 }), 800), MAX_RETRY_DELAY_MS)
  // A zero, negative or non-numeric hint is ignored in favour of the backoff.
  for (const hint of [0, -5, 'soon', Number.NaN, undefined]) {
    assert.equal(retryDelay(Object.assign(new Error('x'), { retryAfterMs: hint }), 800), 800, String(hint))
  }
  assert.equal(retryDelay(new Error('no hint'), 800), 800)
  assert.equal(retryDelay(undefined, 800), 800)
})

test('the backoff itself is clamped to the ceiling', () => {
  assert.equal(retryDelay(undefined, MAX_RETRY_DELAY_MS * 4), MAX_RETRY_DELAY_MS)
  assert.equal(retryDelay(undefined, 0), 0)
})

test('the image policy backs off exponentially and the video one does not', () => {
  assert.equal(IMAGE_RETRY.delay(1), IMAGE_RETRY_DELAY_MS)
  assert.equal(IMAGE_RETRY.delay(2), IMAGE_RETRY_DELAY_MS * 2)
  assert.equal(IMAGE_RETRY.delay(3), IMAGE_RETRY_DELAY_MS * 4)
  assert.equal(VIDEO_DOWNLOAD_RETRY.delay(1), IMAGE_RETRY_DELAY_MS * 2)
  assert.equal(VIDEO_DOWNLOAD_RETRY.delay(3), IMAGE_RETRY_DELAY_MS * 2)
})

test('the attempt budget matches the configuration', () => {
  assert.equal(IMAGE_RETRY.attempts, MAX_IMAGE_ATTEMPTS)
  assert.equal(VIDEO_DOWNLOAD_RETRY.attempts, MAX_VIDEO_DOWNLOAD_ATTEMPTS)
})

test('a transient failure is retried until it succeeds', async () => {
  let calls = 0
  const value = await withRetry(async () => {
    calls += 1
    if (calls < 3) throw coded('NET')
    return 'ok'
  }, undefined, instant())
  assert.equal(value, 'ok')
  assert.equal(calls, 3)
})

test('retries stop at the attempt budget and rethrow the last failure', async () => {
  let calls = 0
  await assert.rejects(
    () => withRetry(async () => {
      calls += 1
      throw coded('NET', 503)
    }, undefined, instant({ attempts: 2 })),
    (error) => error.code === 'NET',
  )
  assert.equal(calls, 2)
})

test('a non-transient failure is surfaced immediately', async () => {
  let calls = 0
  await assert.rejects(
    () => withRetry(async () => {
      calls += 1
      throw coded('FATAL', 400)
    }, undefined, instant()),
    (error) => error.code === 'FATAL',
  )
  assert.equal(calls, 1)
})

test('cancellation wins over a retryable failure', async () => {
  let calls = 0
  const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'NET', status: 503 })
  await assert.rejects(
    () => withRetry(async () => {
      calls += 1
      throw aborted
    }, undefined, instant()),
    (error) => error.name === 'AbortError',
  )
  assert.equal(calls, 1)
})

test('a timeout error is treated as cancellation, not as a network failure', async () => {
  let calls = 0
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError', code: 'NET' })
  await assert.rejects(
    () => withRetry(async () => {
      calls += 1
      throw timeout
    }, undefined, instant()),
    (error) => error.name === 'TimeoutError',
  )
  assert.equal(calls, 1)
})

test('the wait honours the caller signal', async () => {
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  await assert.rejects(
    () => withRetry(async () => {
      calls += 1
      throw coded('NET')
    }, controller.signal, { attempts: 3, codes: [], networkCode: 'NET', delay: () => 5_000 }),
  )
  assert.equal(calls, 1)
})
