/**
 * Unit tests for the video argument helpers: the task-url derivation, the status
 * and failure readers, the produced-file lookup, and the note returned when a
 * render outlives the call.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseVideoArgs,
  pendingVideoResult,
  videoSourceOf,
  videoTaskFailure,
  videoTaskStatus,
  videoTaskUrl,
} from '../src/video-args.js'
import { parseVideoArgs as _unused } from '../src/video-args.js'

const base = { model: 'wan3.0-video', resolution: '720P', ratio: '16:9', duration: 5, waitSeconds: 90 }

test('the task URL is derived by replacing the submit suffix', () => {
  const url = videoTaskUrl('https://h/api/v1/services/aigc/video-generation/video-synthesis', 'task-1')
  assert.equal(url, 'https://h/api/v1/tasks/task-1')
})

test('a task id is URL-encoded so a slash cannot rewrite the path', () => {
  const url = videoTaskUrl('https://h/api/v1/services/aigc/video-generation/video-synthesis', 'a/b c')
  assert.ok(url.endsWith('/tasks/a%2Fb%20c'))
})

test('a base URL without the suffix is refused with an actionable code', () => {
  assert.throws(
    () => videoTaskUrl('https://h/generate', 'task-1'),
    (error) => error.code === 'QWEN_VIDEO_BAD_CONFIG' && error.message.includes('videoBaseUrl'),
  )
})

test('the task status is upper-cased and defaults to UNKNOWN', () => {
  assert.equal(videoTaskStatus({ output: { task_status: ' running ' } }), 'RUNNING')
  assert.equal(videoTaskStatus({ output: { task_status: '' } }), 'UNKNOWN')
  assert.equal(videoTaskStatus({}), 'UNKNOWN')
  assert.equal(videoTaskStatus(undefined), 'UNKNOWN')
})

test('a failure sentence joins the code and the message it has', () => {
  assert.equal(videoTaskFailure({ output: { code: 'DataInsufficient', message: 'bad frame' } }), 'DataInsufficient: bad frame')
  assert.equal(videoTaskFailure({ output: { message: 'only a message' } }), 'only a message')
  assert.equal(videoTaskFailure({ code: 'OnlyCode' }), 'OnlyCode')
  assert.equal(videoTaskFailure({}), 'the service reported no reason')
})

test('the produced video is read from either documented shape', () => {
  assert.equal(videoSourceOf({ output: { video_url: ' https://cdn/a.mp4 ' } }), 'https://cdn/a.mp4')
  assert.equal(videoSourceOf({ output: { video_results: [{ url: '' }, { url: 'https://cdn/b.mp4' }] } }), 'https://cdn/b.mp4')
  assert.equal(videoSourceOf({ output: { video_results: [] } }), undefined)
  assert.equal(videoSourceOf({}), undefined)
})

test('a pending result names the task, its status and the wait that elapsed', () => {
  const result = pendingVideoResult('task-1', base, 'RUNNING', undefined)
  assert.deepEqual(result, {
    model: 'wan3.0-video',
    taskId: 'task-1',
    status: 'pending',
    message: 'The task is still RUNNING after 90 seconds of polling.',
  })
  assert.equal(pendingVideoResult('t', base, undefined, undefined).message.includes('RUNNING'), true)
  assert.equal(pendingVideoResult('t', base, 'RUNNING', 'custom note').message, 'custom note')
})

test('video arguments are normalized with the configured defaults', () => {
  const config = { defaultVideoModel: 'wan3.0-video', defaultVideoResolution: '720P', defaultVideoRatio: '16:9', defaultVideoDuration: 5, videoWaitMs: 60_000 }
  const parsed = parseVideoArgs({ prompt: ' a cat ' }, config)
  assert.equal(parsed.prompt, 'a cat')
  assert.equal(parsed.model, 'wan3.0-video')
  assert.equal(parsed.resolution, '720P')
  assert.equal(parsed.ratio, '16:9')
  assert.equal(parsed.ratioGiven, false)
  assert.equal(parsed.duration, 5)
  assert.equal(parsed.waitSeconds, 60)
  assert.equal(parsed.taskId, undefined)
  assert.equal(parsed.media, undefined)
})

test('video arguments reject every value the service cannot take', () => {
  const config = { defaultVideoModel: 'wan3.0-video', defaultVideoResolution: '720P', defaultVideoRatio: '16:9', defaultVideoDuration: 5, videoWaitMs: 60_000 }
  const rejects = (args) => assert.throws(() => parseVideoArgs(args, config), (error) => error.code === 'INVALID_ARGS')
  rejects(null)
  rejects({})
  rejects({ prompt: 'x', output_dir: 5 })
  rejects({ prompt: 'x', model: 'nope' })
  rejects({ prompt: 'x', resolution: '8K' })
  rejects({ prompt: 'x', ratio: '7:3' })
  rejects({ prompt: 'x', duration: 1 })
  rejects({ prompt: 'x', duration: 2.5 })
  rejects({ prompt: 'x', seed: -5 })
  rejects({ prompt: 'x', wait_seconds: 0 })
  rejects({ prompt: 'x', media: [] })
  rejects({ prompt: 'x', media: [{ type: 'bogus', url: 'u' }] })
  rejects({ prompt: 'x', media: [{ type: 'first_frame' }] })
  rejects({ prompt: 'x', media: [null] })
})

test('media entries are trimmed and keep their order', () => {
  const config = { defaultVideoModel: 'wan3.0-video', defaultVideoResolution: '720P', defaultVideoRatio: '16:9', defaultVideoDuration: 5, videoWaitMs: 60_000 }
  const parsed = parseVideoArgs({
    media: [{ type: 'first_frame', url: '  https://cdn/a.png  ' }, { type: 'reference_audio', url: 'https://cdn/a.mp3' }],
  }, config)
  assert.deepEqual(parsed.media, [
    { type: 'first_frame', url: 'https://cdn/a.png' },
    { type: 'reference_audio', url: 'https://cdn/a.mp3' },
  ])
  assert.equal(parsed.prompt, '')
})

test('a task id alone is a resumable call', () => {
  const config = { defaultVideoModel: 'wan3.0-video', defaultVideoResolution: '720P', defaultVideoRatio: '16:9', defaultVideoDuration: 5, videoWaitMs: 60_000 }
  const parsed = parseVideoArgs({ task_id: '  task-9  ', wait_seconds: 5 }, config)
  assert.equal(parsed.taskId, 'task-9')
  assert.equal(parsed.waitSeconds, 5)
})

test('an explicit ratio and the audio flag are remembered', () => {
  const config = { defaultVideoModel: 'wan3.0-video', defaultVideoResolution: '720P', defaultVideoRatio: '16:9', defaultVideoDuration: 5, videoWaitMs: 60_000 }
  const parsed = parseVideoArgs({ prompt: 'x', ratio: '9:16', audio: true, watermark: false, prompt_extend: true, seed: 7, duration: -1, resolution: '480p' }, config)
  assert.equal(parsed.ratioGiven, true)
  assert.equal(parsed.ratio, '9:16')
  assert.equal(parsed.audio, true)
  assert.equal(parsed.watermark, false)
  assert.equal(parsed.promptExtend, true)
  assert.equal(parsed.seed, 7)
  assert.equal(parsed.duration, -1)
  assert.equal(parsed.resolution, '480P')
})
