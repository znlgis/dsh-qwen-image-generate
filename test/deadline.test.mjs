/**
 * Deadline contract for the tools this plugin declares.
 *
 * DSH arms a cooperative per-call deadline only for a definition that declares
 * `timeoutMs`, and it replaces the result with its own generic timeout error when
 * that deadline wins. A deadline shorter than a window the tool itself accepts
 * would therefore cut paid work short, so the pairing is asserted here: each
 * declared deadline must cover the longest call its own arguments allow.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { parseArgs } from '../src/image-args.js'
import { parseVideoArgs } from '../src/video-args.js'
import {
  DEADLINE_SLACK_MS,
  DEFAULT_TIMEOUT_MS,
  DOWNLOAD_CEILING_MS,
  LIST_TIMEOUT_MS,
  MAX_IMAGE_TIMEOUT_MS,
  MAX_VIDEO_WAIT_SECONDS,
  VIDEO_DOWNLOAD_BUDGET_MS,
  VIDEO_SUBMIT_BUDGET_MS,
  imageToolTimeoutMs,
  resolveConfig,
  videoToolTimeoutMs,
} from '../src/config.js'

/** Register the plugin against stub services and return its tool definitions. */
const register = (rawConfig = {}) => {
  const tools = {}
  const ctx = {
    get: () => undefined,
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
  }
  apply(ctx, rawConfig)
  return tools
}

const isPositiveInteger = (value) => Number.isInteger(value) && value > 0

test('every tool declares a positive host deadline', () => {
  const tools = register()
  assert.deepEqual(Object.keys(tools).sort(), ['qwen_image_generate', 'qwen_image_list', 'qwen_video_generate'])
  for (const [name, definition] of Object.entries(tools)) {
    assert.equal(isPositiveInteger(definition.timeoutMs), true, name + ' must declare a positive integer timeoutMs')
  }
})

test('the image deadline covers the largest budget the tool accepts', () => {
  const config = resolveConfig({})
  const deadline = imageToolTimeoutMs(config)
  assert.equal(deadline > MAX_IMAGE_TIMEOUT_MS + DOWNLOAD_CEILING_MS, true)
  // The argument bound and the derived deadline move together: the deadline is
  // only useful while it stays above every call the tool would start.
  assert.equal(deadline > parseArgs({ prompt: 'x', timeout_ms: MAX_IMAGE_TIMEOUT_MS }, config).timeoutMs, true)
  assert.equal(deadline - MAX_IMAGE_TIMEOUT_MS >= DOWNLOAD_CEILING_MS + DEADLINE_SLACK_MS, true)
})

test('a raised image budget raises the declared deadline with it', () => {
  const quiet = resolveConfig({})
  // Past the argument cap, because below it the cap already sets the deadline.
  const raised = resolveConfig({ timeoutMs: DEFAULT_TIMEOUT_MS * 8 })
  assert.equal(imageToolTimeoutMs(raised) > imageToolTimeoutMs(quiet), true)
  assert.equal(imageToolTimeoutMs(raised) > raised.timeoutMs, true)
})

test('the video deadline covers submission, the longest wait and the download', () => {
  const config = resolveConfig({})
  const deadline = videoToolTimeoutMs(config)
  const floor = VIDEO_SUBMIT_BUDGET_MS + MAX_VIDEO_WAIT_SECONDS * 1_000 + VIDEO_DOWNLOAD_BUDGET_MS
  assert.equal(deadline > floor, true, 'the deadline must outlast submit + wait + one download')
  assert.equal(deadline > parseVideoArgs({ prompt: 'x', wait_seconds: MAX_VIDEO_WAIT_SECONDS }, config).waitSeconds * 1_000, true)
})

test('a raised video wait raises the declared deadline with it', () => {
  const quiet = resolveConfig({})
  // Past the accepted maximum, because below it the maximum sets the deadline.
  const raised = resolveConfig({ videoWaitMs: (MAX_VIDEO_WAIT_SECONDS + 600) * 1_000 })
  assert.equal(videoToolTimeoutMs(raised) > videoToolTimeoutMs(quiet), true)
  assert.equal(videoToolTimeoutMs(raised) > raised.videoWaitMs + VIDEO_SUBMIT_BUDGET_MS, true)
})

test('the list deadline stays small: one local ledger read', () => {
  const tools = register()
  assert.equal(tools.qwen_image_list.timeoutMs, LIST_TIMEOUT_MS)
  assert.equal(LIST_TIMEOUT_MS <= 60_000, true)
})

test('the argument caps stay in step with the declared deadlines', () => {
  const config = resolveConfig({})
  assert.throws(() => parseArgs({ prompt: 'x', timeout_ms: MAX_IMAGE_TIMEOUT_MS + 1 }, config), /INVALID_ARGS|timeout_ms must be an integer/u)
  assert.throws(() => parseVideoArgs({ prompt: 'x', wait_seconds: MAX_VIDEO_WAIT_SECONDS + 1 }, config), /wait_seconds must be an integer/u)
})
