/**
 * Unit tests for the `qwen_video_generate` tool entry: resume warnings, the
 * render blocks, the failure and cancellation branches of the poll loop, and the
 * presentation metadata.
 */

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const root = await mkdtemp(join(tmpdir(), 'qwen-video-tool-'))
const realFetch = globalThis.fetch
after(async () => {
  globalThis.fetch = realFetch
  await rm(root, { recursive: true, force: true })
})

const MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'latin1'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isomiso2avc1mp41', 'latin1'),
])

const makeTools = async (name, config = {}) => {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  const tools = {}
  const ctx = {
    get: (service) => {
      if (service === 'credentials') return { resolve: async () => ({ value: 'sk-test' }) }
      if (service === 'workingDirectory') return { ensure: async () => directory }
      return undefined
    },
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
  }
  apply(ctx, { videoPollIntervalMs: 1, videoWaitMs: 2_000, ...config })
  return { tools, directory }
}
const exec = { agent: { id: 'a', options: {}, session: {} }, signal: undefined }

/**
 * Answer submissions and polls from a scripted list of task bodies. Once the
 * script runs out a poll keeps answering RUNNING, which is what a real long
 * render looks like; the download is served by URL.
 */
const serveVideo = (script) => {
  const queue = [...script]
  const abortError = () => Object.assign(new Error('the polling was cancelled'), { name: 'AbortError' })
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (init?.signal?.aborted) throw abortError()
    if (target === 'https://cdn/v.mp4') return new Response(MP4, { headers: { 'content-type': 'video/mp4' } })
    if (!init?.body) {
      const next = queue.shift() ?? { output: { task_status: 'RUNNING' } }
      if (next instanceof Response) return next
      return new Response(JSON.stringify(next), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ output: { task_id: 'task-1' } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

test('resuming with a different model warns and keeps the recorded one', async () => {
  const { tools, directory } = await makeTools('resume')
  // The video leaf is `qwen-videos` under the session directory.
  await mkdir(join(directory, 'qwen-videos'), { recursive: true })
  await writeFile(join(directory, 'qwen-videos', '.pending-tasks.json'), JSON.stringify({ 'task-1': { model: 'wan3.0-video', prompt: 'a cat' } }))
  serveVideo([{ output: { task_status: 'SUCCEEDED', video_url: 'https://cdn/v.mp4' } }])
  const result = await tools.qwen_video_generate.execute({ task_id: 'task-1', model: 'wan3.0-video-prime' }, exec)
  assert.equal(result.model, 'wan3.0-video')
  assert.equal(result.warnings.some((warning) => warning.includes('was ignored on resume')), true)
})

test('resuming with a prompt warns that it was ignored', async () => {
  const { tools, directory } = await makeTools('resume-prompt')
  await mkdir(join(directory, 'qwen-videos'), { recursive: true })
  await writeFile(join(directory, 'qwen-videos', '.pending-tasks.json'), JSON.stringify({ 'task-1': { model: 'wan3.0-video' } }))
  serveVideo([{ output: { task_status: 'SUCCEEDED', video_url: 'https://cdn/v.mp4' } }])
  const result = await tools.qwen_video_generate.execute({ task_id: 'task-1', prompt: 'another cat' }, exec)
  assert.equal(result.warnings.some((warning) => warning.includes('were ignored')), true)
})

test('the renderer shows a pending task and its resume hint', async () => {
  const { tools } = await makeTools('render-pending')
  const blocks = tools.qwen_video_generate.output.render({}, { model: 'wan3.0-video', taskId: 't', status: 'pending', message: 'still rendering' })
  assert.equal(blocks[0].text.includes('still rendering'), true)
  assert.equal(blocks[0].text.includes('task_id "t"'), true)
  assert.deepEqual(tools.qwen_video_generate.output.presentationMeta({}, { taskId: 't', status: 'pending' }), { taskId: 't' })
})

test('the renderer lists a finished file and any warnings', async () => {
  const { tools } = await makeTools('render-done')
  const blocks = tools.qwen_video_generate.output.render({}, {
    model: 'wan3.0-video',
    taskId: 't',
    status: 'succeeded',
    video: { path: '/v.mp4', bytes: 12, mediaType: 'video/mp4', durationSeconds: 5, ratio: '16:9' },
    warnings: ['one note'],
  })
  assert.equal(blocks[0].text.includes('(12 bytes, video/mp4, 5s, 16:9)'), true)
  assert.equal(blocks[1].text.includes('one note'), true)
  assert.deepEqual(tools.qwen_video_generate.output.presentationMeta({}, { taskId: 't', status: 'succeeded', video: { path: '/v.mp4' } }), { paths: ['/v.mp4'] })
})

test('a task that ends as FAILED drops its id and reports the reason', async () => {
  const { tools, directory } = await makeTools('failed')
  serveVideo([{ output: { task_status: 'FAILED', code: 'BadInput', message: 'no such frame' } }])
  await assert.rejects(
    () => tools.qwen_video_generate.execute({ prompt: 'a cat' }, exec),
    (error) => error.code === 'QWEN_VIDEO_TASK_FAILED' && error.message.includes('BadInput: no such frame'),
  )
  await assert.rejects(() => readFile(join(directory, 'qwen-videos', '.pending-tasks.json'), 'utf8'), (error) => error.code === 'ENOENT')
})

test('a finished task without a video URL keeps its id and fails clearly', async () => {
  const { tools, directory } = await makeTools('no-url')
  serveVideo([{ output: { task_status: 'SUCCEEDED' } }])
  await assert.rejects(
    () => tools.qwen_video_generate.execute({ prompt: 'a cat' }, exec),
    (error) => error.code === 'QWEN_VIDEO_NO_VIDEO',
  )
  await assert.rejects(() => readFile(join(directory, 'qwen-videos', '.pending-tasks.json'), 'utf8'), (error) => error.code === 'ENOENT')
})

test('a poll that never answers inside the budget stays pending', async () => {
  const { tools } = await makeTools('pending', { videoWaitMs: 60 })
  serveVideo([{ output: { task_status: 'RUNNING' } }])
  const result = await tools.qwen_video_generate.execute({ prompt: 'a cat', wait_seconds: 1 }, exec)
  assert.equal(result.status, 'pending')
  assert.equal(result.message.includes('still RUNNING'), true)
})

test('a cancelled wait returns the task id instead of throwing', async () => {
  const { tools } = await makeTools('cancel')
  const controller = new AbortController()
  serveVideo([{ output: { task_status: 'RUNNING' } }])
  // Abort after the submission so the poll sleep is what gets cancelled.
  setTimeout(() => controller.abort(), 30)
  const result = await tools.qwen_video_generate.execute({ prompt: 'a cat', wait_seconds: 5 }, { agent: exec.agent, signal: controller.signal })
  assert.equal(result.status, 'pending')
  assert.equal(result.taskId, 'task-1')
})

test('the presentation metadata names the model and the effective defaults', async () => {
  const { tools } = await makeTools('present')
  const tool = tools.qwen_video_generate
  assert.deepEqual(tool.presentCall({ prompt: 'a cat', model: 'happyhorse-1.1-t2v', duration: 3, resolution: '480P' }), {
    card: 'generic',
    title: 'Generate video (happyhorse-1.1-t2v)',
    kind: 'other',
    rawInput: { prompt: 'a cat', duration: 3, resolution: '480P' },
  })
  const fallback = tool.presentCall(null)
  assert.equal(fallback.title, 'Generate video (wan3.0-video)')
  assert.equal(fallback.rawInput.duration, 5)
  assert.equal(fallback.rawInput.resolution, '720P')
  assert.equal(fallback.rawInput.prompt, undefined)
})

test('a finished render writes its manifest record', async () => {
  const { tools, directory } = await makeTools('manifest')
  serveVideo([{ output: { task_status: 'SUCCEEDED', video_url: 'https://cdn/v.mp4' }, usage: { video_duration: 5, video_ratio: '16:9' } }])
  const result = await tools.qwen_video_generate.execute({ prompt: 'a cat', seed: 3, audio: true }, exec)
  assert.equal(result.status, 'succeeded')
  const rows = (await readFile(join(directory, 'qwen-videos', '.manifest.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'video')
  assert.equal(rows[0].seed, 3)
  assert.equal(rows[0].audio, true)
  assert.equal(rows[0].durationSeconds, 5)
  assert.equal(rows[0].renderedRatio, '16:9')
})
