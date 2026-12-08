/**
 * Unit tests for the shared helpers: signal combination, cancellation-aware
 * sleep, outcome mapping, and the small string utilities every error message
 * depends on.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  baseNameOf,
  combineSignals,
  isAbortError,
  isNonBlankString,
  mapSettled,
  requestSignal,
  shortSource,
  sleep,
  stamp,
} from '../src/util.js'

test('blank strings are not names', () => {
  assert.equal(isNonBlankString('x'), true)
  assert.equal(isNonBlankString('  x  '), true)
  assert.equal(isNonBlankString(''), false)
  assert.equal(isNonBlankString('   '), false)
  assert.equal(isNonBlankString(undefined), false)
  assert.equal(isNonBlankString(null), false)
  assert.equal(isNonBlankString(5), false)
})

test('a remote source is shortened for a message but kept readable', () => {
  assert.equal(shortSource('https://cdn.example/a.png'), 'https://cdn.example/a.png')
  assert.equal(shortSource(undefined), '')
  assert.equal(shortSource(42), '42')
  const long = 'https://cdn.example/' + 'a'.repeat(200)
  const shortened = shortSource(long)
  assert.equal(shortened.length, 120)
  assert.ok(shortened.endsWith('...'))
  // Exactly at the boundary nothing is cut.
  const exact = 'z'.repeat(120)
  assert.equal(shortSource(exact), exact)
})

test('the base name is taken with either separator', () => {
  assert.equal(baseNameOf('a/b/c.png'), 'c.png')
  assert.equal(baseNameOf('a\\b\\c.png'), 'c.png')
  assert.equal(baseNameOf('plain.png'), 'plain.png')
  assert.equal(baseNameOf(''), '')
})

test('the timestamp is fixed-width so files sort together', () => {
  const value = stamp(new Date(2026, 0, 2, 3, 4, 5))
  assert.equal(value, '20260102_030405')
  assert.match(stamp(), /^\d{8}_\d{6}$/u)
})

test('combining without a caller returns the budget signal unchanged', () => {
  const timeout = AbortSignal.timeout(50)
  assert.equal(combineSignals(undefined, timeout), timeout)
})

test('combining produces a signal that follows either input', () => {
  const caller = new AbortController()
  const timeout = new AbortController()
  const combined = combineSignals(caller.signal, timeout.signal)
  assert.equal(combined.aborted, false)
  caller.abort()
  assert.equal(combined.aborted, true)
})

test('the fallback path works when AbortSignal.any is unavailable', () => {
  const original = AbortSignal.any
  try {
    delete AbortSignal.any
    const timeout = new AbortController()
    // Neither input is aborted yet: the fallback wires both listeners.
    const caller = new AbortController()
    const combined = combineSignals(caller.signal, timeout.signal)
    assert.equal(typeof combined.addEventListener, 'function')
    assert.equal(combined.aborted, false)
    timeout.abort()
    assert.equal(combined.aborted, true)

    // An already-aborted input short-circuits to an aborted signal.
    const already = AbortSignal.abort()
    const immediate = combineSignals(already, new AbortController().signal)
    assert.equal(immediate.aborted, true)
    const immediateTimeout = combineSignals(new AbortController().signal, AbortSignal.abort())
    assert.equal(immediateTimeout.aborted, true)
  } finally {
    AbortSignal.any = original
  }
})

test('a request signal follows the caller and its own budget', () => {
  const controller = new AbortController()
  const signal = requestSignal({ signal: controller.signal }, 40)
  assert.equal(signal.aborted, false)
  controller.abort()
  assert.equal(signal.aborted, true)
})

test('sleep resolves after its interval', async () => {
  const started = Date.now()
  await sleep(10)
  assert.ok(Date.now() - started >= 5)
})

test('sleep rejects immediately when the signal is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => sleep(1_000, controller.signal), (error) => error.name === 'AbortError')
})

test('an abort during the wait rejects and clears the timer', async () => {
  const controller = new AbortController()
  const pending = sleep(5_000, controller.signal)
  controller.abort()
  await assert.rejects(() => pending, (error) => error.name === 'AbortError')
})

test('cancellation names are recognised and nothing else is', () => {
  assert.equal(isAbortError({ name: 'AbortError' }), true)
  assert.equal(isAbortError({ name: 'TimeoutError' }), true)
  assert.equal(isAbortError(new Error('nope')), false)
  assert.equal(isAbortError(undefined), false)
  assert.equal(isAbortError({ name: 'Error' }), false)
})

test('mapSettled preserves order and bounds concurrency', async () => {
  let running = 0
  let peak = 0
  const outcomes = await mapSettled([1, 2, 3, 4, 5], 2, async (value) => {
    running += 1
    peak = Math.max(peak, running)
    await sleep(1)
    running -= 1
    return value * 2
  })
  assert.deepEqual(outcomes.map((entry) => entry.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
  assert.deepEqual(outcomes.map((entry) => entry.value), [2, 4, 6, 8, 10])
  assert.ok(peak <= 2, 'peak concurrency was ' + peak)
})

test('mapSettled records a rejection without stopping its siblings', async () => {
  const outcomes = await mapSettled([0, 1, 2], 3, async (value) => {
    if (value === 1) throw new Error('boom')
    return value
  })
  assert.equal(outcomes[0].status, 'fulfilled')
  assert.equal(outcomes[1].status, 'rejected')
  assert.equal(outcomes[1].reason.message, 'boom')
  assert.equal(outcomes[2].status, 'fulfilled')
})

test('mapSettled handles an empty list and a zero limit', async () => {
  assert.deepEqual(await mapSettled([], 3, async () => 1), [])
  // A zero concurrency cap starts no worker, so the result keeps its length but
  // every slot stays unfilled rather than holding an explicit undefined.
  const unstarted = await mapSettled([1, 2], 0, async (value) => value)
  assert.equal(unstarted.length, 2)
  assert.equal(unstarted[0], undefined)
  assert.equal(unstarted[1], undefined)
})
