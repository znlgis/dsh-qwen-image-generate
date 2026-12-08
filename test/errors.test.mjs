/**
 * Unit tests for the failure shapes: every error the tools raise carries a stable
 * code and a sentence the model can act on.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ImageArgsError, QwenImageError, abortError, oversizeError, tooSmallError } from '../src/errors.js'
import { MIN_REFERENCE_SIDE } from '../src/config.js'

test('a QwenImageError keeps its code and status', () => {
  const error = new QwenImageError('nope', 'QWEN_TEST', 503)
  assert.equal(error.message, 'nope')
  assert.equal(error.name, 'QwenImageError')
  assert.equal(error.code, 'QWEN_TEST')
  assert.equal(error.status, 503)
  assert.ok(error instanceof Error)
})

test('an argument error is always INVALID_ARGS', () => {
  const error = new ImageArgsError('pass a prompt')
  assert.equal(error.code, 'INVALID_ARGS')
  assert.equal(error.name, 'ImageArgsError')
  assert.equal(error.status, undefined)
})

test('an oversize error names the byte count and the knob', () => {
  const error = oversizeError('the generated image', 2048, 1024, 'maxImageBytes', 'TOO_LARGE')
  assert.equal(error.code, 'TOO_LARGE')
  assert.equal(error.message, 'the generated image is 2048 bytes, over the 1024-byte cap; raise maxImageBytes to accept it')
})

test('a too-small reference names the minimum and the fix', () => {
  const error = tooSmallError('"ref.png"', { width: 10, height: 20 })
  assert.equal(error.code, 'QWEN_IMAGE_BAD_INPUT')
  assert.equal(error.message.includes('"ref.png"'), true)
  assert.equal(error.message.includes('10x20px'), true)
  assert.equal(error.message.includes(String(MIN_REFERENCE_SIDE) + 'x' + String(MIN_REFERENCE_SIDE)), true)
  assert.equal(error.message.includes('enlarge or re-export'), true)
})

test('a locally raised cancellation is shaped like the platform one', () => {
  const error = abortError()
  assert.equal(error.name, 'AbortError')
  assert.equal(error.message, 'the tool call was cancelled')
  assert.equal(abortError('stopped early').message, 'stopped early')
})
