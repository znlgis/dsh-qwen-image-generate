/**
 * Unit tests for the configuration resolver. The bundle patch supplies these
 * values by name, so a wrong default or a silently dropped entry would change
 * behaviour for every user without any code change.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_VIDEO_BYTES,
  DEFAULT_MODEL,
  DEFAULT_SIZE,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_VIDEO_BASE_URL,
  DEFAULT_VIDEO_DURATION,
  DEFAULT_VIDEO_MODEL,
  DEFAULT_VIDEO_POLL_INTERVAL_MS,
  DEFAULT_VIDEO_RATIO,
  DEFAULT_VIDEO_RESOLUTION,
  DEFAULT_VIDEO_TIMEOUT_MS,
  DEFAULT_VIDEO_WAIT_MS,
  resolveConfig,
} from '../src/config.js'

test('an empty or non-object config resolves to the documented defaults', () => {
  for (const raw of [undefined, null, {}, 5, 'x', []]) {
    const config = resolveConfig(raw)
    assert.equal(config.apiKeyEnv, DEFAULT_API_KEY_ENV)
    assert.equal(config.baseUrl, DEFAULT_BASE_URL)
    assert.equal(config.defaultModel, DEFAULT_MODEL)
    assert.equal(config.defaultSize, DEFAULT_SIZE)
    assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS)
    assert.equal(config.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES)
    assert.equal(config.outputDir, '')
    assert.deepEqual(config.allowedSizes, [])
    assert.equal(config.asciiStems, false)
    assert.equal(config.videoBaseUrl, DEFAULT_VIDEO_BASE_URL)
    assert.equal(config.defaultVideoModel, DEFAULT_VIDEO_MODEL)
    assert.equal(config.defaultVideoResolution, DEFAULT_VIDEO_RESOLUTION)
    assert.equal(config.defaultVideoRatio, DEFAULT_VIDEO_RATIO)
    assert.equal(config.defaultVideoDuration, DEFAULT_VIDEO_DURATION)
    assert.equal(config.videoTimeoutMs, DEFAULT_VIDEO_TIMEOUT_MS)
    assert.equal(config.videoPollIntervalMs, DEFAULT_VIDEO_POLL_INTERVAL_MS)
    assert.equal(config.videoWaitMs, DEFAULT_VIDEO_WAIT_MS)
  }
})

test('text values are trimmed, and a blank one falls back', () => {
  const config = resolveConfig({ baseUrl: '  https://x  ', defaultModel: '   ', outputDir: ' out/path ' })
  assert.equal(config.baseUrl, 'https://x')
  assert.equal(config.defaultModel, DEFAULT_MODEL)
  assert.equal(config.outputDir, 'out/path')
})

test('numeric values are floored, and a non-positive one falls back', () => {
  const config = resolveConfig({ timeoutMs: 5000.9, maxImageBytes: -1, videoWaitMs: 0, maxVideoBytes: '3000' })
  assert.equal(config.timeoutMs, 5000)
  assert.equal(config.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES)
  assert.equal(config.videoWaitMs, DEFAULT_VIDEO_WAIT_MS)
  // A numeric string is not a number, so it falls back like any other bad value.
  assert.equal(config.maxVideoBytes, DEFAULT_MAX_VIDEO_BYTES)
})

test('only an explicit true enables asciiStems', () => {
  assert.equal(resolveConfig({ asciiStems: true }).asciiStems, true)
  for (const value of [false, 'true', 1, null, undefined]) {
    assert.equal(resolveConfig({ asciiStems: value }).asciiStems, false, String(value))
  }
})

test('the allowed-size list keeps only non-blank strings, trimmed', () => {
  const config = resolveConfig({ allowedSizes: ['1024*1024', '  1280*720  ', '', '   ', 5, null, {}, ['x']] })
  assert.deepEqual(config.allowedSizes, ['1024*1024', '1280*720'])
})

test('a non-array allowed-size value becomes an empty list', () => {
  for (const value of ['1024*1024', 5, {}, null]) {
    assert.deepEqual(resolveConfig({ allowedSizes: value }).allowedSizes, [], String(value))
  }
})

test('every documented default is a usable value', () => {
  assert.ok(DEFAULT_API_KEY_ENV.length > 0)
  assert.match(DEFAULT_BASE_URL, /^https:\/\//u)
  assert.match(DEFAULT_VIDEO_BASE_URL, /^https:\/\//u)
  assert.match(DEFAULT_SIZE, /^[0-9]+\*[0-9]+$/u)
  for (const value of [DEFAULT_TIMEOUT_MS, DEFAULT_MAX_IMAGE_BYTES, DEFAULT_VIDEO_TIMEOUT_MS, DEFAULT_VIDEO_POLL_INTERVAL_MS, DEFAULT_VIDEO_WAIT_MS]) {
    assert.ok(Number.isInteger(value) && value > 0, String(value))
  }
})
