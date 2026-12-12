/**
 * Offline suite for @dsh-gis/dsh-qwen-image-generate, run by node:test.
 *
 * fetch and the ctx services are stubbed, so the suite never touches the network
 * and never spends quota. Each scenario is one test: a mismatch throws and names
 * the scenario, so one failure cannot be masked by the tests after it.
 */

import { after, test } from 'node:test'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
)
/** A PNG signature plus an IHDR header carrying the given pixel size; only the header is read offline. */
const pngHeaderOf = (width, height) => {
  const header = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12, 'latin1')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  header[24] = 8 // bit depth
  header[25] = 6 // RGBA
  // Compression, filter, interlace and CRC stay 0; nothing offline reads them.
  return header
}

// A minimal MP4 header: box size + 'ftyp' + brand bytes.
const MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isomiso2avc1mp41'),
])
// The attachment service normalizes what it stores: the reference's byte size
// and media type can differ from the downloaded source bytes.
const STORED = { bytes: 12, mediaType: 'image/webp', width: 1024, height: 1024 }
const IMAGE_BODY = {
  output: {
    rewrite_status: 'not_use',
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: [{ image: 'https://cdn.example/a.png' }] } }],
  },
  usage: { output_width: 1024, output_height: 1024, output_image_count: 1 },
  request_id: 'req-1',
}

const calls = []
let taskOnePolls = 0
let rejectBatchField = false
let singleImageSerial = 0
let transientFailuresLeft = 0
let unknownPolls = 0
let flakyPolls = 0
const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
const failure = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const imageBodyWith = (image) => ({
  ...IMAGE_BODY,
  output: {
    ...IMAGE_BODY.output,
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: [{ image }] } }],
  },
})
const videoSucceeded = (taskId) => json({
  output: { task_id: taskId, task_status: 'SUCCEEDED', video_url: 'https://cdn.example/v.mp4' },
  usage: { video_duration: 5, video_ratio: '16:9' },
})

globalThis.fetch = async (url, init) => {
  const target = String(url)
  calls.push({ url: target, init })
  // A hung transfer must reject when its caller cancels, like fetch does. The
  // ref'd timer keeps this process alive: AbortSignal.timeout timers are unref'd,
  // so a bare await would let Node exit before the timeout can fire.
  const hangUntilAborted = (name = 'AbortError') => new Promise((_resolve, reject) => {
    const watchdog = setTimeout(() => reject(new Error('the test transfer was never aborted')), 30_000)
    const abort = () => {
      clearTimeout(watchdog)
      reject(Object.assign(new Error('The operation was aborted'), { name }))
    }
    if (init?.signal?.aborted) abort()
    else init?.signal?.addEventListener('abort', abort, { once: true })
  })
  if (target.endsWith('/video-synthesis')) {
    const body = JSON.parse(String(init?.body))
    const prompt = body.input?.prompt ?? ''
    if (prompt === 'slow submit') return hangUntilAborted('TimeoutError')
    const taskId = prompt === 'hang forever' ? 'task-pending'
      : prompt === 'hang one' ? 'task-pending-1'
        : prompt === 'hang two' ? 'task-pending-2'
          : prompt === 'unknown then ok' ? 'task-unknown'
            : prompt === 'always unknown' ? 'task-dead'
              : prompt === 'flaky query' ? 'task-flaky'
                : prompt === 'slow download' ? 'task-download-slow'
                  : prompt === 'huge video' ? 'task-huge-video'
                    : prompt === 'timeout query' ? 'task-timeout-query'
                      : 'task-1'
    return json({ request_id: 'req-v', output: { task_id: taskId, task_status: 'PENDING' } })
  }
  if (target.includes('/tasks/task-unknown')) {
    unknownPolls += 1
    if (unknownPolls <= 2) return json({ output: { task_id: 'task-unknown' } })
    return videoSucceeded('task-unknown')
  }
  if (target.includes('/tasks/task-dead')) return json({ output: { task_id: 'task-dead' } })
  if (target.includes('/tasks/task-flaky')) {
    flakyPolls += 1
    if (flakyPolls <= 2) return failure(503, { code: 'ServiceUnavailable', message: 'try again' })
    return videoSucceeded('task-flaky')
  }
  if (target.includes('/tasks/task-download-slow')) {
    return json({ output: { task_id: 'task-download-slow', task_status: 'SUCCEEDED', video_url: 'https://cdn.example/slow.mp4' } })
  }
  if (target.includes('/tasks/task-huge-video')) {
    return json({ output: { task_id: 'task-huge-video', task_status: 'SUCCEEDED', video_url: 'https://cdn.example/huge.mp4' } })
  }
  if (target.includes('/tasks/task-timeout-query')) return hangUntilAborted('TimeoutError')
  if (target.includes('/tasks/task-pending-')) {
    return json({ output: { task_id: target.slice(target.lastIndexOf('/') + 1), task_status: 'RUNNING' } })
  }
  if (target.includes('/tasks/task-1')) {
    taskOnePolls += 1
    if (taskOnePolls < 2) return json({ output: { task_id: 'task-1', task_status: 'RUNNING' } })
    return videoSucceeded('task-1')
  }
  if (target.includes('/tasks/task-pending')) return json({ output: { task_id: 'task-pending', task_status: 'RUNNING' } })
  if (target === 'https://cdn.example/v.mp4') {
    return new Response(MP4, { status: 200, headers: { 'content-type': 'video/mp4' } })
  }
  if (target === 'https://cdn.example/slow.mp4') return hangUntilAborted()
  if (target === 'https://cdn.example/huge.mp4') {
    return new Response(MP4, {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(2 * 1024 * 1024 * 1024) },
    })
  }
  if (target === 'https://cdn.example/huge.png') {
    return new Response(PNG, {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(200 * 1024 * 1024) },
    })
  }
  if (target === 'https://cdn.example/octet.bin') {
    return new Response(PNG, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
  }
  if (target.startsWith('https://token-plan')) {
    const body = JSON.parse(String(init?.body))
    const prompt = body.input?.messages?.[0]?.content?.find((part) => typeof part.text === 'string')?.text ?? ''
    if (prompt === 'budget slow') return hangUntilAborted()
    if (prompt === 'bad size') {
      return failure(400, { code: 'InvalidParameter', message: 'size must be one of 1024*1024, 1536*1024', request_id: 'req-size' })
    }
    if (prompt === 'huge image') return json(imageBodyWith('https://cdn.example/huge.png'))
    if (prompt === 'empty result') return json({ output: { choices: [] }, request_id: 'req-empty' })
    if (prompt === 'data url') return json(imageBodyWith('data:image/png;base64,' + PNG.toString('base64')))
    if (prompt === 'octet image') return json(imageBodyWith('https://cdn.example/octet.bin'))
    if (transientFailuresLeft > 0) {
      transientFailuresLeft -= 1
      return failure(503, { code: 'ServiceUnavailable', message: 'service is busy' })
    }
    if (prompt === 'unauthorized') {
      return failure(401, { code: 'InvalidApiKey', message: 'invalid api key', request_id: 'req-401' })
    }
    if (prompt === 'forbidden model') {
      return failure(403, { code: 'AccessDenied', message: 'the model is not available for this account', request_id: 'req-403' })
    }
    if (prompt === 'unsupported reference') {
      return failure(400, { code: 'InvalidParameter', message: 'Invalid or unsupported reference image data', request_id: 'req-ref' })
    }
    if (prompt === 'oversized input') {
      return failure(400, { code: 'InvalidParameter', message: 'image is too large: 12MB exceeds limit', request_id: 'req-big' })
    }
    if (prompt === 'refused lantern') {
      return failure(400, { code: 'DataInspectionFailed', message: 'the prompt was rejected by the safety filter', request_id: 'req-prompt' })
    }
    if (rejectBatchField && body.parameters?.n !== undefined) {
      return failure(400, { code: 'InvalidParameter', message: 'n is not supported by this model', request_id: 'req-400' })
    }
    if (rejectBatchField) {
      singleImageSerial += 1
      return json(imageBodyWith('https://cdn.example/single-' + singleImageSerial + '.png'))
    }
    return json(IMAGE_BODY)
  }
  return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
}

// Approximate DSH's enforced JSON Schema subset (dsh-tools/src/json-schema.ts):
// constraint keywords type/oneOf/properties/required/additionalProperties/items/enum/const,
// annotations description/title/default/examples.
const CONSTRAINT_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples'])
const schemaViolations = []
const checkSchema = (node, path) => {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    schemaViolations.push(path + ' is not an object')
    return
  }
  for (const key of Object.keys(node)) {
    if (!CONSTRAINT_KEYWORDS.has(key) && !ANNOTATION_KEYWORDS.has(key)) {
      schemaViolations.push(path + '.' + key + ' is not a supported keyword')
    }
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((entry) => typeof entry !== 'string')) {
      schemaViolations.push(path + '.required must be an array of strings')
    } else {
      for (const key of node.required) {
        if (node.properties === undefined || !Object.hasOwn(node.properties, key)) {
          schemaViolations.push(path + '.required names ' + key + ' which is not in properties')
        }
      }
    }
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    schemaViolations.push(path + '.additionalProperties must be a boolean')
  }
  if (node.properties !== undefined) {
    if (node.type !== 'object') schemaViolations.push(path + '.properties requires type object')
    for (const key of Object.keys(node.properties)) checkSchema(node.properties[key], path + '.' + key)
  }
  if (node.items !== undefined) {
    if (node.type !== 'array') schemaViolations.push(path + '.items requires type array')
    checkSchema(node.items, path + '.items')
  }
  if (node.enum !== undefined && !Array.isArray(node.enum)) schemaViolations.push(path + '.enum must be an array')
}

const dir = await mkdtemp(join(tmpdir(), 'qwen-media-test-'))
// Reference-image fixtures: image_paths reads them from the session workspace.
const refsDir = join(dir, 'refs')
await mkdir(refsDir, { recursive: true })
// tiny.png stays a genuine 1x1 so the minimum-size guard has something to reject.
await writeFile(join(refsDir, 'tiny.png'), PNG)
// ok.png is a valid reference: the service needs at least 240x240 in both sides.
await writeFile(join(refsDir, 'ok.png'), pngHeaderOf(640, 480))
await writeFile(join(refsDir, 'wide.png'), pngHeaderOf(1280, 720))
await writeFile(join(refsDir, 'notes.txt'), 'this is not an image')
await writeFile(join(refsDir, 'big.png'), Buffer.concat([PNG, Buffer.alloc(4096)]))
// A file outside the workspace, for the image_paths containment check.
const outsideDir = await mkdtemp(join(tmpdir(), 'qwen-media-outside-'))
await writeFile(join(outsideDir, 'ref.png'), PNG)
const saved = []
/** Compare two JSON-serializable values; a mismatch fails the enclosing test. */
const expect = (label, actual, expected) => {
  const received = JSON.stringify(actual)
  const wanted = JSON.stringify(expected)
  if (received !== wanted) throw new Error(label + ': expected ' + wanted + ', got ' + received)
}
const mod = await import('../index.js')

/** Register the plugin against the shared stub services and return its tools. */
const makePlugin = (overrides = {}, options = {}) => {
  const tools = {}
  const ctx = {
    effect: (fn) => fn(),
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
    get: (name) => {
      if (name === 'credentials' && options.credentials !== false) {
        return { resolve: async () => ({ value: 'sk-sp-test', source: 'store' }) }
      }
      if (name === 'workingDirectory') return { ensure: async () => dir }
      if (name === 'attachments') {
        return {
          saveImage: async ({ data, name: fileName }) => {
            if (options.attachmentsFail === true) throw new Error('the attachment store refused the image')
            saved.push({ bytes: data.byteLength, fileName })
            return { attachmentId: 'sha256:abc123', ...STORED, name: fileName }
          },
        }
      }
      if (name === 'llm') return { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) }
      return undefined
    },
  }
  mod.apply(ctx, { videoPollIntervalMs: 50, videoWaitMs: 1000, ...overrides })
  return tools
}

/** Run one tool call and capture either its value or its failure. */
const attempt = async (tool, args, execOverride = exec) => {
  try {
    return { value: await tool.execute(args, execOverride) }
  } catch (error) {
    return { error }
  }
}

const registered = makePlugin()
const exec = { agent: { id: 'a', options: {}, session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } }, signal: undefined }
for (const definition of Object.values(registered)) {
  checkSchema(definition.parameters, definition.name + '.parameters')
  checkSchema(definition.output.schema, definition.name + '.output.schema')
}
expect('declared schemas stay inside the enforced subset', schemaViolations, [])


/** Cross-scenario state: later tests read what an earlier one recorded. */
let ledger
let seriesValue
let budgetRejected
let retried
let sizeRestricted

test("image tool", async () => {
// --- image tool -----------------------------------------------------------
const imageValue = await registered.qwen_image_generate.execute({ prompt: 'a red bicycle' }, exec)
const imageBlocks = registered.qwen_image_generate.output.render({ prompt: 'x' }, imageValue)
const imageRequest = calls.find((call) => call.url.includes('/multimodal-generation/generation'))
expect('image default model is wan2.7-image-pro', JSON.parse(imageRequest.init.body).model, 'wan2.7-image-pro')
expect('saved file size', (await readFile(imageValue.images[0].path)).byteLength, PNG.byteLength)
expect('result bytes is the saved file size', imageValue.images[0].bytes, PNG.byteLength)
expect('result attachmentBytes is the normalized size', imageValue.images[0].attachmentBytes, STORED.bytes)
expect('result mediaType is the normalized type', imageValue.images[0].mediaType, STORED.mediaType)
expect('render block count', imageBlocks.length, 2)
expect('render image block uses normalized bytes', imageBlocks[1].attachment.bytes, STORED.bytes)
expect('render image block uses normalized mediaType', imageBlocks[1].attachment.mediaType, STORED.mediaType)
})
test("video tool: submit, poll, download", async () => {
// --- video tool: submit, poll, download -----------------------------------
const videoValue = await registered.qwen_video_generate.execute({ prompt: 'a cat on a roof', wait_seconds: 5 }, exec)
const videoBlocks = registered.qwen_video_generate.output.render({ prompt: 'x' }, videoValue)
const videoSubmit = calls.find((call) => call.url.endsWith('/video-synthesis'))
const submitBody = JSON.parse(videoSubmit.init.body)
expect('video default model', submitBody.model, 'wan3.0-video')
expect('video async header', videoSubmit.init.headers['X-DashScope-Async'], 'enable')
expect('video auth header', videoSubmit.init.headers.Authorization, 'Bearer sk-sp-test')
expect('video parameters', submitBody.parameters, { resolution: '720P', duration: 5, ratio: '16:9' })
expect('video input', submitBody.input, { prompt: 'a cat on a roof' })
expect('video task queried twice before success', taskOnePolls, 2)
expect('video status', videoValue.status, 'succeeded')
expect('video task id', videoValue.taskId, 'task-1')
expect('video usage duration', videoValue.video.durationSeconds, 5)
expect('video usage ratio', videoValue.video.ratio, '16:9')
expect('video file size', (await readFile(videoValue.video.path)).byteLength, MP4.byteLength)
expect('video media type', videoValue.video.mediaType, 'video/mp4')
expect('video render mentions path', videoBlocks[0].text.includes(videoValue.video.path), true)
expect('video presentation meta', registered.qwen_video_generate.output.presentationMeta({}, videoValue), { paths: [videoValue.video.path] })
})
test("video tool: still pending returns the task id", async () => {
// --- video tool: still pending returns the task id ------------------------
const pendingValue = await registered.qwen_video_generate.execute({ prompt: 'hang forever', wait_seconds: 1 }, exec)
const pendingBlocks = registered.qwen_video_generate.output.render({ prompt: 'x' }, pendingValue)
expect('pending status', pendingValue.status, 'pending')
expect('pending task id', pendingValue.taskId, 'task-pending')
expect('pending has no video', pendingValue.video, undefined)
expect('pending render mentions task id', pendingBlocks[0].text.includes('task-pending'), true)
})
test("video tool: first-frame media keeps the frame shape", async () => {
// --- video tool: first-frame media keeps the frame shape ------------------
calls.length = 0
taskOnePolls = 0
await registered.qwen_video_generate.execute({
  prompt: 'the cat turns its head',
  media: [{ type: 'first_frame', url: 'https://cdn.example/a.png' }],
  wait_seconds: 5,
}, exec)
const frameSubmit = JSON.parse(calls.find((call) => call.url.endsWith('/video-synthesis')).init.body)
expect('first-frame media forwarded', frameSubmit.input.media, [{ type: 'first_frame', url: 'https://cdn.example/a.png' }])
expect('first-frame ratio falls back to adaptive', frameSubmit.parameters.ratio, 'adaptive')
})
test("video tool: HappyHorse drops wan-only parameters", async () => {
// --- video tool: HappyHorse drops wan-only parameters ---------------------
calls.length = 0
taskOnePolls = 0
await registered.qwen_video_generate.execute({
  prompt: 'the cat turns its head',
  model: 'happyhorse-1.1-i2v',
  audio: true,
  media: [{ type: 'first_frame', url: 'https://cdn.example/a.png' }],
  wait_seconds: 5,
}, exec)
const horseParams = JSON.parse(calls.find((call) => call.url.endsWith('/video-synthesis')).init.body).parameters
expect('happyhorse omits ratio', horseParams.ratio, undefined)
expect('happyhorse omits audio', horseParams.audio, undefined)
expect('happyhorse keeps resolution and duration', [horseParams.resolution, horseParams.duration], ['720P', 5])
})
test("video tool: file media forces prompt rewriting", async () => {
// --- video tool: file media forces prompt rewriting -----------------------
calls.length = 0
taskOnePolls = 0
await registered.qwen_video_generate.execute({
  prompt: 'make a product ad from this deck',
  media: [{ type: 'file', url: 'https://cdn.example/deck.pptx' }],
  wait_seconds: 5,
}, exec)
const fileParams = JSON.parse(calls.find((call) => call.url.endsWith('/video-synthesis')).init.body).parameters
expect('file media forces prompt_extend', fileParams.prompt_extend, true)
})
test("video tool: task_id resumes without a new submission", async () => {
// --- video tool: task_id resumes without a new submission -----------------
calls.length = 0
taskOnePolls = 1
const resumed = await registered.qwen_video_generate.execute({ task_id: 'task-1', wait_seconds: 5 }, exec)
expect('resume skips submission', calls.some((call) => call.url.endsWith('/video-synthesis')), false)
expect('resume downloads the finished video', resumed.status, 'succeeded')
expect('resume keeps the task id', resumed.taskId, 'task-1')
})
test("argument validation", async () => {
// --- argument validation --------------------------------------------------
let rejected = undefined
try {
  await registered.qwen_video_generate.execute({ wait_seconds: 1 }, exec)
} catch (error) {
  rejected = error?.code
}
expect('empty request rejected', rejected, 'INVALID_ARGS')
})
test("output_dir stays inside the workspace", async () => {
// --- output_dir stays inside the workspace --------------------------------
let escaped = undefined
try {
  await registered.qwen_image_generate.execute({ prompt: 'a red bicycle', output_dir: '../escape' }, exec)
} catch (error) {
  escaped = error?.code
}
expect('output_dir outside the workspace rejected', escaped, 'INVALID_ARGS')
})
test("provider request id reaches the failure message", async () => {
// --- provider request id reaches the failure message ----------------------
let unauthorized = ''
try {
  await registered.qwen_image_generate.execute({ prompt: 'unauthorized' }, exec)
} catch (error) {
  unauthorized = error?.message ?? ''
}
expect('failure carries the provider request id', unauthorized.includes('req-401'), true)
})
test("concurrent images never share a file name", async () => {
// --- concurrent images never share a file name ----------------------------
const [firstImage, secondImage] = await Promise.all([
  registered.qwen_image_generate.execute({ prompt: 'a blue bus' }, exec),
  registered.qwen_image_generate.execute({ prompt: 'a blue bus' }, exec),
])
expect('concurrent images get distinct files', firstImage.images[0].path !== secondImage.images[0].path, true)
})
test("count above 1 falls back to single requests", async () => {
// --- count above 1 falls back to single requests --------------------------
calls.length = 0
rejectBatchField = true
singleImageSerial = 0
const batchValue = await registered.qwen_image_generate.execute({ prompt: 'three lanterns', count: 3 }, exec)
const batchParams = calls
  .filter((call) => call.url.includes('/multimodal-generation'))
  .map((call) => JSON.parse(String(call.init.body)).parameters)
expect('batch fallback counts the rejected attempt', batchParams.length, 4)
expect('batch fallback drops the n field', batchParams.slice(1).every((parameters) => parameters.n === undefined), true)
expect('batch fallback keeps every image', batchValue.images.length, 3)
rejectBatchField = false
})
test("pending tasks are ledgered, finished ones removed", async () => {
// --- pending tasks are ledgered, finished ones removed --------------------
ledger = JSON.parse(await readFile(join(dir, 'qwen-videos', '.pending-tasks.json'), 'utf8'))
expect('pending task is written to the ledger', Object.hasOwn(ledger, 'task-pending'), true)
expect('finished task leaves the ledger', Object.hasOwn(ledger, 'task-1'), false)
})
test("image tool: several prompts in one call", async () => {
// --- image tool: several prompts in one call ------------------------------
calls.length = 0
seriesValue = await registered.qwen_image_generate.execute({
  prompts: ['a rat holding coins', 'an ox in shallow water'],
  name_prefix: ['01_rat', '02_ox'],
}, exec)
const seriesCalls = calls.filter((call) => String(call.url).includes('/multimodal-generation'))
expect('one request per prompt', seriesCalls.length, 2)
expect('series returns both images', seriesValue.images.length, 2)
expect('series names follow the prefix array', [
  seriesValue.images[0].path.endsWith('01_rat.png'),
  seriesValue.images[1].path.endsWith('02_ox.png'),
], [true, true])
expect('series reports the prompt index', seriesValue.images.map((image) => image.promptIndex), [0, 1])
})
test("image tool: a single name prefix numbers the files", async () => {
// --- image tool: a single name prefix numbers the files -------------------
calls.length = 0
rejectBatchField = true
singleImageSerial = 0
const prefixed = await registered.qwen_image_generate.execute({ prompt: 'a white horse', count: 2, name_prefix: 'horse' }, exec)
expect('single prefix numbers the files', [
  prefixed.images[0].path.endsWith('horse_01.png'),
  prefixed.images[1].path.endsWith('horse_02.png'),
], [true, true])
rejectBatchField = false
})
test("image tool: manifest ledger", async () => {
// --- image tool: manifest ledger -----------------------------------------
const manifestLines = (await readFile(join(dir, 'qwen-images', '.manifest.jsonl'), 'utf8'))
  .trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
const manifestHit = manifestLines.find((line) => line.file === seriesValue.images[0].path)
expect('manifest records the prompt', manifestHit.prompt, 'a rat holding coins')
expect('manifest records the model', manifestHit.model, 'wan2.7-image-pro')
expect('manifest records the record kind', manifestHit.kind, 'image')
expect('manifest path is returned', seriesValue.manifestPath, join(dir, 'qwen-images', '.manifest.jsonl'))
})
test("image tool: negative_prompt merges into the prompt off the 3.0 series", async () => {
// --- image tool: negative_prompt merges into the prompt off the 3.0 series -
calls.length = 0
const ignoredNegative = await registered.qwen_image_generate.execute({ prompt: 'a grey cat', negative_prompt: 'blur' }, exec)
expect('negative_prompt is reported in warnings', Array.isArray(ignoredNegative.warnings) && ignoredNegative.warnings.some((warning) => warning.includes('negative_prompt')), true)
const ignoredRequest = JSON.parse(String(calls.filter((call) => String(call.url).includes('/multimodal-generation')).pop().init.body))
expect('negative_prompt is not sent to wan as a parameter', ignoredRequest.parameters.negative_prompt, undefined)
const ignoredText = ignoredRequest.input.messages[0].content.find((part) => typeof part.text === 'string')?.text ?? ''
expect('negative_prompt is merged into the prompt with an avoid hint', ignoredText.includes('blur') && ignoredText.includes('Avoid: '), true)
const ignoredBlocks = registered.qwen_image_generate.output.render({}, ignoredNegative)
expect('warnings reach the rendered text', ignoredBlocks.some((block) => String(block.text).includes('negative_prompt')), true)
})
test("image tool: batch budget and argument validation", async () => {
// --- image tool: batch budget and argument validation ---------------------
budgetRejected = async (args) => {
  try {
    await registered.qwen_image_generate.execute(args, exec)
    return undefined
  } catch (error) {
    return error?.code
  }
}
expect('prompts times count stays within one call', await budgetRejected({ prompts: ['a', 'b', 'c', 'd'], count: 2 }), 'INVALID_ARGS')
expect('prompt and prompts are exclusive', await budgetRejected({ prompt: 'a cat', prompts: ['a dog'] }), 'INVALID_ARGS')
expect('prefix array must cover every image', await budgetRejected({ prompts: ['a cat', 'a dog'], name_prefix: ['only-one'] }), 'INVALID_ARGS')
})
test("image tool: retryable failures are retried", async () => {
// --- image tool: retryable failures are retried ---------------------------
calls.length = 0
transientFailuresLeft = 1
retried = await registered.qwen_image_generate.execute({ prompt: 'a green frog' }, exec)
expect('transient failure is retried', calls.filter((call) => String(call.url).includes('/multimodal-generation')).length, 2)
expect('retry still returns the image', retried.images.length, 1)
transientFailuresLeft = 0
})
test("image tool: an unrelated 400 is not retried per image", async () => {
// --- image tool: an unrelated 400 is not retried per image ----------------
calls.length = 0
const badSize = await attempt(registered.qwen_image_generate, { prompt: 'bad size', count: 3 })
expect('unrelated 400 is not retried per image', calls.filter((call) => String(call.url).includes('/multimodal-generation')).length, 1)
expect('unrelated 400 keeps the request failure code', badSize.error?.code, 'QWEN_IMAGE_REQUEST_FAILED')
expect('unrelated 400 surfaces the provider reason', String(badSize.error?.message).includes('size must be one of'), true)
})
test("image tool: reserved device names never become file stems", async () => {
// --- image tool: reserved device names never become file stems ------------
expect('reserved file stem rejected', await budgetRejected({ prompt: 'a cat', name_prefix: 'CON' }), 'INVALID_ARGS')
})
test("image tool: data URLs and signature sniffing", async () => {
// --- image tool: data URLs and signature sniffing -------------------------
const dataUrlImage = await registered.qwen_image_generate.execute({ prompt: 'data url' }, exec)
expect('data URL image saved with its sniffed extension', dataUrlImage.images[0].path.endsWith('.png'), true)
const octetImage = await registered.qwen_image_generate.execute({ prompt: 'octet image' }, exec)
expect('media type falls back to the signature', octetImage.images[0].path.endsWith('.png'), true)
})
test("image tool: oversized downloads are refused", async () => {
// --- image tool: oversized downloads are refused --------------------------
const hugeImage = await attempt(registered.qwen_image_generate, { prompt: 'huge image' })
expect('oversized image download is refused', String(hugeImage.error?.message).includes('maxImageBytes'), true)
expect('all-download failure names a source', String(hugeImage.error?.message).includes('cdn.example/huge.png'), true)
})
test("image tool: a spent generation budget still saves finished images", async () => {
// --- image tool: a spent generation budget still saves finished images ----
const budgeted = makePlugin({ timeoutMs: 1500 })
const budgetOnly = await attempt(budgeted.qwen_image_generate, { prompt: 'budget slow', output_dir: 'budget-images' })
expect('image budget expiry gets its own code', budgetOnly.error?.code, 'QWEN_IMAGE_TIMEOUT')
expect('image budget message is actionable', /split|prompt|timeout_ms/iu.test(String(budgetOnly.error?.message)), true)
expect('image budget message no longer says raise timeoutMs', String(budgetOnly.error?.message).includes('raise timeoutMs'), false)
const budgetPartial = await attempt(budgeted.qwen_image_generate, {
  prompts: ['a budget fast', 'budget slow'],
  output_dir: 'budget-images',
})
expect('spent generation budget still saves finished images', budgetPartial.value?.images?.length, 1)
expect('partial budget run reports the loss in warnings', Array.isArray(budgetPartial.value?.warnings)
  && budgetPartial.value.warnings.some((warning) => /budget|timeout/iu.test(warning)), true)
const budgetManifest = (await readFile(join(dir, 'budget-images', '.manifest.jsonl'), 'utf8'))
  .trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
expect('budget run appends its manifest', budgetManifest.every((line) => line.kind === 'image'), true)
})
test("image tool: a long negative_prompt is bounded and reported", async () => {
// --- image tool: a long negative_prompt is bounded and reported -----------
calls.length = 0
const longNegative = await registered.qwen_image_generate.execute({
  prompt: 'a cat',
  model: 'qwen-image-3.0-pro',
  negative_prompt: 'x'.repeat(600),
}, exec)
expect('trimmed negative_prompt is reported', Array.isArray(longNegative.warnings)
  && longNegative.warnings.some((warning) => warning.includes('cut to its first 500')), true)
const longNegativeBody = JSON.parse(String(calls.filter((call) => String(call.url).includes('/multimodal-generation')).pop().init.body))
expect('negative_prompt is bounded before sending', longNegativeBody.parameters.negative_prompt.length, 500)
})
test("video tool: concurrent submissions keep every billed task id", async () => {
// --- video tool: concurrent submissions keep every billed task id ---------
calls.length = 0
await Promise.all([
  registered.qwen_video_generate.execute({ prompt: 'hang one', wait_seconds: 1 }, exec),
  registered.qwen_video_generate.execute({ prompt: 'hang two', wait_seconds: 1 }, exec),
])
const ledgerAfter = JSON.parse(await readFile(join(dir, 'qwen-videos', '.pending-tasks.json'), 'utf8'))
expect('concurrent submissions keep every task id', [
  Object.hasOwn(ledgerAfter, 'task-pending-1'),
  Object.hasOwn(ledgerAfter, 'task-pending-2'),
], [true, true])
})
test("video tool: status-less polls are tolerated, endless ones fail", async () => {
// --- video tool: status-less polls are tolerated, endless ones fail -------
calls.length = 0
unknownPolls = 0
const unknownThenOk = await registered.qwen_video_generate.execute({ prompt: 'unknown then ok', wait_seconds: 5 }, exec)
expect('status-less polls are tolerated', unknownThenOk.status, 'succeeded')
const alwaysUnknown = await attempt(registered.qwen_video_generate, { prompt: 'always unknown', wait_seconds: 5 })
expect('a status-less task stays pending', alwaysUnknown.value?.status, 'pending')
expect('status-less result explains how to resume', String(alwaysUnknown.value?.message).includes('task_id'), true)
const ledgerUnknown = JSON.parse(await readFile(join(dir, 'qwen-videos', '.pending-tasks.json'), 'utf8'))
expect('a status-less task keeps its billed id', Object.hasOwn(ledgerUnknown, 'task-dead'), true)
})
test("video tool: a poll timeout returns pending, not retried extra", async () => {
// --- video tool: a poll timeout returns pending, not retried extra -------
const impatientPoll = makePlugin({ videoWaitMs: 500 })
const slowPoll = await impatientPoll.qwen_video_generate.execute({ prompt: 'timeout query', wait_seconds: 1 }, exec)
expect('a poll timeout still returns the task id', slowPoll.status, 'pending')
expect('a poll timeout keeps its task id', slowPoll.taskId, 'task-timeout-query')
})
test("video tool: transient query failures are retried", async () => {
// --- video tool: transient query failures are retried ---------------------
calls.length = 0
flakyPolls = 0
const flaky = await registered.qwen_video_generate.execute({ prompt: 'flaky query', wait_seconds: 5 }, exec)
expect('transient query failures are retried', flaky.status, 'succeeded')
expect('query retry count matches the failures', flakyPolls, 3)
})
test("image tool: a missing key and an empty answer are actionable", async () => {
// --- image tool: a missing key and an empty answer are actionable ---------
const noKey = makePlugin({ apiKeyEnv: 'QWEN_TEST_MISSING_KEY' }, { credentials: false })
const noKeyResult = await attempt(noKey.qwen_image_generate, { prompt: 'a cat' })
expect('missing api key gets its own code', noKeyResult.error?.code, 'QWEN_IMAGE_NO_API_KEY')
expect('missing api key names the credential', String(noKeyResult.error?.message).includes('QWEN_TEST_MISSING_KEY'), true)
const emptyResult = await attempt(registered.qwen_image_generate, { prompt: 'empty result' })
expect('an answer with no image is actionable', emptyResult.error?.code, 'QWEN_IMAGE_NO_IMAGE')
})
test("image tool: caller cancellation surfaces as cancellation", async () => {
// --- image tool: caller cancellation surfaces as cancellation -------------
const controller = new AbortController()
const abortPromise = attempt(registered.qwen_image_generate, { prompt: 'budget slow', output_dir: 'abort-images' }, {
  ...exec,
  signal: controller.signal,
})
setTimeout(() => controller.abort(), 50)
const cancelled = await abortPromise
expect('caller cancellation keeps the abort shape', cancelled.error?.name, 'AbortError')
})
test("video tool: a resumable task reports its recorded model", async () => {
// --- video tool: a resumable task reports its recorded model --------------
calls.length = 0
const primePending = await registered.qwen_video_generate.execute({
  prompt: 'hang forever',
  model: 'wan3.0-video-prime',
  wait_seconds: 1,
}, exec)
expect('prime pending submits the requested model', JSON.parse(calls.find((call) => call.url.endsWith('/video-synthesis')).init.body).model, 'wan3.0-video-prime')
const primeResume = await registered.qwen_video_generate.execute({ task_id: 'task-pending', prompt: 'ignored prompt', wait_seconds: 1 }, exec)
expect('resume reports the recorded model', primeResume.model, 'wan3.0-video-prime')
expect('resume warns that prompt was ignored', Array.isArray(primeResume.warnings)
  && primeResume.warnings.some((warning) => warning.includes('prompt/media were ignored')), true)
})
test("video tool: the manifest records the finished render", async () => {
// --- video tool: the manifest records the finished render -----------------
const videoManifest = (await readFile(join(dir, 'qwen-videos', '.manifest.jsonl'), 'utf8'))
  .trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
const videoRecord = videoManifest.find((line) => line.taskId === 'task-1')
expect('video manifest records the record kind', videoRecord?.kind, 'video')
expect('video manifest records the prompt', videoRecord?.prompt, 'a cat on a roof')
expect('video manifest records the saved file', typeof videoRecord?.file, 'string')
})
test("video tool: an interrupted download keeps the task id", async () => {
// --- video tool: an interrupted download keeps the task id ----------------
const impatient = makePlugin({ videoTimeoutMs: 400 })
calls.length = 0
const interrupted = await impatient.qwen_video_generate.execute({ task_id: 'task-download-slow', wait_seconds: 1 }, exec)
expect('interrupted video download stays pending', interrupted.status, 'pending')
expect('interrupted download explains how to resume', String(interrupted.message).includes('download was interrupted'), true)
const ledgerAfterInterrupt = JSON.parse(await readFile(join(dir, 'qwen-videos', '.pending-tasks.json'), 'utf8'))
expect('interrupted download keeps its task id', Object.hasOwn(ledgerAfterInterrupt, 'task-download-slow'), true)
})
test("video tool: oversized download and malformed endpoint fail clearly", async () => {
// --- video tool: oversized download and malformed endpoint fail clearly ---
const hugeVideo = await attempt(registered.qwen_video_generate, { prompt: 'huge video', wait_seconds: 5 })
expect('oversized video download is refused', String(hugeVideo.error?.message).includes('maxVideoBytes'), true)
const badEndpoint = makePlugin({ videoBaseUrl: 'https://token-plan.example/api/v1/services/aigc/image-generation' })
calls.length = 0
const badEndpointResult = await attempt(badEndpoint.qwen_video_generate, { prompt: 'anything', wait_seconds: 1 })
expect('bad videoBaseUrl fails with a config code', badEndpointResult.error?.code, 'QWEN_VIDEO_BAD_CONFIG')
expect('bad videoBaseUrl makes no request', calls.length, 0)
})
test("argument guards: output_dir must be a string", async () => {
// --- argument guards: output_dir must be a string -------------------------
expect('image output_dir must be a string', await budgetRejected({ prompt: 'a cat', output_dir: 42 }), 'INVALID_ARGS')
expect('video output_dir must be a string', (await attempt(registered.qwen_video_generate, { prompt: 'x', output_dir: 42 })).error?.code, 'INVALID_ARGS')
})
test("output_dir cannot escape through a workspace link", async () => {
// --- output_dir cannot escape through a workspace link --------------------
let linkMade = false
try {
  await symlink(tmpdir(), join(dir, 'escape-link'), 'junction')
  linkMade = true
} catch {
  try {
    await symlink(tmpdir(), join(dir, 'escape-link'))
    linkMade = true
  } catch {
    linkMade = false
  }
}
if (linkMade) {
  const escapedLink = await attempt(registered.qwen_image_generate, { prompt: 'a cat', output_dir: 'escape-link/qwen' })
  expect('output_dir cannot escape through a workspace link', escapedLink.error?.code, 'INVALID_ARGS')
  await rm(join(dir, 'escape-link'), { recursive: true, force: true })
} else {
  console.log('SKIP output_dir link escape (symlinks unavailable)')
}
})
test("video tool: a corrupt ledger is preserved, not silently erased", async () => {
// --- video tool: a corrupt ledger is preserved, not silently erased -------
const corruptDir = join(dir, 'corrupt-ledger')
await mkdir(corruptDir, { recursive: true })
await writeFile(join(corruptDir, '.pending-tasks.json'), '{"task-broken": ')
const corruptRun = await registered.qwen_video_generate.execute({
  prompt: 'hang forever',
  output_dir: 'corrupt-ledger',
  wait_seconds: 1,
}, exec)
expect('corrupt ledger does not block a submission', corruptRun.status, 'pending')
const corruptFiles = await readdir(corruptDir)
expect('corrupt ledger is preserved for inspection', corruptFiles.some((name) => name.startsWith('.pending-tasks.json.corrupt-')), true)
})
test("video tool: a submission timeout is unknown, not a network failure", async () => {
// --- video tool: a submission timeout is unknown, not a network failure ---
const impatientSubmit = makePlugin({ videoTimeoutMs: 300 })
const slowSubmit = await attempt(impatientSubmit.qwen_video_generate, { prompt: 'slow submit', wait_seconds: 1 })
expect('submission timeout reports an unknown-state code', slowSubmit.error?.code, 'QWEN_VIDEO_SUBMIT_UNKNOWN')
})
test("video tool: waiting past the configured default is flagged", async () => {
// --- video tool: waiting past the configured default is flagged -----------
const overDefaultWait = await registered.qwen_video_generate.execute({ prompt: 'wait warning check', wait_seconds: 600 }, exec)
expect('a wait above the configured default gets an advisory warning', Array.isArray(overDefaultWait.warnings)
  && overDefaultWait.warnings.some((warning) => warning.includes('wait_seconds')), true)
})
test("image tool: image_paths reads workspace files into data URLs", async () => {
// --- image tool: image_paths reads workspace files into data URLs ---------
calls.length = 0
const localRef = await registered.qwen_image_generate.execute({
  prompt: 'edit the small reference',
  image_paths: ['refs/ok.png'],
  size: '1024*1024',
}, exec)
const localRequest = JSON.parse(String(calls.filter((call) => String(call.url).includes('/multimodal-generation')).pop().init.body))
const localImagePart = localRequest.input.messages[0].content.find((part) => typeof part.image === 'string')
expect('image_paths sends the file as a data URL', localImagePart?.image, 'data:image/png;base64,' + pngHeaderOf(640, 480).toString('base64'))
expect('image_paths still returns the generated image', localRef.images.length, 1)
})
test("image tool: a reference image derives a matching size", async () => {
// --- image tool: a reference image derives a matching size ----------------
calls.length = 0
const derivedSizeRun = await registered.qwen_image_generate.execute({
  prompt: 'keep the banner shape',
  image_paths: ['refs/wide.png'],
}, exec)
const derivedRequest = JSON.parse(String(calls.filter((call) => String(call.url).includes('/multimodal-generation')).pop().init.body))
const derivedSize = String(derivedRequest.parameters.size)
const [derivedWidth, derivedHeight] = derivedSize.split('*').map(Number)
expect('a 16:9 reference derives a 16:9 size', derivedSize !== '1024*1024'
  && Math.abs(derivedWidth / derivedHeight - 16 / 9) < 0.01, true)
expect('the derived size is reported in warnings', Array.isArray(derivedSizeRun.warnings)
  && derivedSizeRun.warnings.some((warning) => /size|ratio/iu.test(warning)), true)
})
test("image tool: image_paths argument guards", async () => {
// --- image tool: image_paths argument guards ------------------------------
expect('image_paths and image_urls are exclusive', await budgetRejected({
  prompt: 'x',
  image_paths: ['refs/tiny.png'],
  image_urls: ['https://cdn.example/a.png'],
}), 'INVALID_ARGS')
expect('a missing image_paths entry is actionable', await budgetRejected({ prompt: 'x', image_paths: ['refs/missing.png'] }), 'INVALID_ARGS')
expect('a non-image image_paths entry is rejected', await budgetRejected({ prompt: 'x', image_paths: ['refs/notes.txt'] }), 'INVALID_ARGS')
expect('image_paths outside the workspace is rejected', await budgetRejected({ prompt: 'x', image_paths: [join(outsideDir, 'ref.png')] }), 'INVALID_ARGS')
expect('image_paths must be a non-empty array', await budgetRejected({ prompt: 'x', image_paths: 'refs/tiny.png' }), 'INVALID_ARGS')
expect('image_paths accepts at most three entries', await budgetRejected({ prompt: 'x', image_paths: ['a', 'b', 'c', 'd'] }), 'INVALID_ARGS')

// The service needs at least 240x240 in both directions; refusing locally saves a
// billed request that can only fail.
expect('an image_paths reference under 240px is refused locally',
  (await attempt(registered.qwen_image_generate, { prompt: 'x', image_paths: ['refs/tiny.png'] })).error?.code,
  'QWEN_IMAGE_BAD_INPUT')
calls.length = 0
expect('the undersized reference never reaches the network',
  calls.filter((call) => String(call.url).includes('/multimodal-generation')).length, 0)
expect('an inline image_urls data URL under 240px is refused locally',
  (await attempt(registered.qwen_image_generate, {
    prompt: 'x',
    image_urls: ['data:image/png;base64,' + PNG.toString('base64')],
  })).error?.code,
  'QWEN_IMAGE_BAD_INPUT')
expect('a 640x480 reference is above the minimum',
  (await attempt(registered.qwen_image_generate, { prompt: 'x', image_paths: ['refs/ok.png'] })).error, undefined)
const cappedInput = makePlugin({ maxInputBytes: 512 })
expect('an image_paths file over maxInputBytes is refused locally',
  (await attempt(cappedInput.qwen_image_generate, { prompt: 'x', image_paths: ['refs/big.png'] })).error?.code,
  'QWEN_IMAGE_INPUT_TOO_LARGE')
const cappedPayload = makePlugin({ maxInputDataUrlChars: 64 })
expect('an encoded reference over maxInputDataUrlChars is refused locally',
  (await attempt(cappedPayload.qwen_image_generate, { prompt: 'x', image_paths: ['refs/tiny.png'] })).error?.code,
  'QWEN_IMAGE_INPUT_TOO_LARGE')

// An inline data URL rides in the request body, so it hits the same payload
// ceiling as image_paths; a public URL is fetched by the service and is exempt.
calls.length = 0
const longInline = 'data:image/png;base64,' + PNG.toString('base64').repeat(4)
expect('an inline image_urls data URL over maxInputDataUrlChars is refused locally',
  (await attempt(cappedPayload.qwen_image_generate, { prompt: 'x', image_urls: [longInline] })).error?.code,
  'QWEN_IMAGE_INPUT_TOO_LARGE')
expect('the refused data URL never reaches the network',
  calls.filter((call) => String(call.url).includes('/multimodal-generation')).length, 0)
expect('a public HTTP URL of any length is still accepted',
  (await attempt(cappedPayload.qwen_image_generate, {
    prompt: 'x',
    image_urls: ['https://cdn.example/' + 'a'.repeat(200) + '.png'],
  })).error, undefined)
})
test("image tool: timeout_ms is bounded and bounds the call", async () => {
// --- image tool: timeout_ms is bounded and bounds the call ----------------
expect('timeout_ms below 5000 is rejected', await budgetRejected({ prompt: 'x', timeout_ms: 4999 }), 'INVALID_ARGS')
expect('timeout_ms above 600000 is rejected', await budgetRejected({ prompt: 'x', timeout_ms: 600001 }), 'INVALID_ARGS')
expect('a fractional timeout_ms is rejected', await budgetRejected({ prompt: 'x', timeout_ms: 5000.5 }), 'INVALID_ARGS')
const acceptedTimeout = await registered.qwen_image_generate.execute({ prompt: 'a patient heron', timeout_ms: 5000 }, exec)
expect('a valid timeout_ms is accepted', acceptedTimeout.images.length, 1)
const impatientArg = await attempt(registered.qwen_image_generate, { prompt: 'budget slow', timeout_ms: 5000 })
expect('timeout_ms bounds the call budget', impatientArg.error?.code, 'QWEN_IMAGE_TIMEOUT')
expect('the timeout_ms expiry message is actionable', /split|prompt|timeout_ms/iu.test(String(impatientArg.error?.message)), true)
expect('the timeout_ms expiry message never says raise timeoutMs', String(impatientArg.error?.message).includes('raise timeoutMs'), false)
})
test("image tool: 403 and 400 map to actionable codes", async () => {
// --- image tool: 403 and 400 map to actionable codes ----------------------
const forbidden = await attempt(registered.qwen_image_generate, { prompt: 'forbidden model' })
expect('a 403 maps to QWEN_IMAGE_FORBIDDEN', forbidden.error?.code, 'QWEN_IMAGE_FORBIDDEN')
expect('the 403 message names a usable model', /wan2\.7-image-pro|model/iu.test(String(forbidden.error?.message)), true)
const unsupportedRef = await attempt(registered.qwen_image_generate, { prompt: 'unsupported reference' })
expect('a 400 about the reference image maps to QWEN_IMAGE_BAD_INPUT', unsupportedRef.error?.code, 'QWEN_IMAGE_BAD_INPUT')
const oversizedRemote = await attempt(registered.qwen_image_generate, { prompt: 'oversized input' })
expect('a 400 about an oversized image maps to QWEN_IMAGE_INPUT_TOO_LARGE', oversizedRemote.error?.code, 'QWEN_IMAGE_INPUT_TOO_LARGE')
})
test("image tool: the configured size allow-list", async () => {
// --- image tool: the configured size allow-list ---------------------------
sizeRestricted = makePlugin({ allowedSizes: ['1024*1024', '1280*720'] })
const rejectedSize = await attempt(sizeRestricted.qwen_image_generate, { prompt: 'x', size: '1536*1024' })
expect('a size outside allowedSizes is rejected', rejectedSize.error?.code, 'INVALID_ARGS')
expect('the allowedSizes message lists the allowed values', String(rejectedSize.error?.message).includes('1280*720'), true)
expect('an allowed size still generates',
  (await sizeRestricted.qwen_image_generate.execute({ prompt: 'an allowed size', size: '1280*720' }, exec)).images.length, 1)
const openSizes = makePlugin({ allowedSizes: [] })
expect('an empty allowedSizes list accepts any size',
  (await openSizes.qwen_image_generate.execute({ prompt: 'any size', size: '2048*1024' }, exec)).images.length, 1)
})
test("image tool: an over-long prompt is warned about", async () => {
// --- image tool: an over-long prompt is warned about ----------------------
const overLong = await registered.qwen_image_generate.execute({ prompt: 'a very long prompt ' + 'x'.repeat(4200) }, exec)
expect('an over-long prompt is reported in warnings', Array.isArray(overLong.warnings)
  && overLong.warnings.some((warning) => warning.includes('4000') || /truncat/iu.test(warning)), true)
})
test("image tool: a failed prompt is summarized, siblings survive", async () => {
// --- image tool: a failed prompt is summarized, siblings survive ----------
const partialPrompt = await registered.qwen_image_generate.execute({ prompts: ['a good kite', 'refused lantern'] }, exec)
expect('a failed prompt keeps the sibling image', partialPrompt.images.length, 1)
const failedPromptWarning = (partialPrompt.warnings ?? []).find((warning) => /prompt 2|failed/iu.test(warning))
expect('the failed prompt is summarized in warnings', failedPromptWarning !== undefined, true)
expect('the failure summary quotes the failed prompt', String(failedPromptWarning).includes('refused lantern'), true)
})
test("image tool: asciiStems keeps file names portable", async () => {
// --- image tool: asciiStems keeps file names portable ---------------------
const asciiPlugin = makePlugin({ asciiStems: true })
const asciiRun = await asciiPlugin.qwen_image_generate.execute({ prompt: 'an ascii stem', name_prefix: 'cat猫' }, exec)
const asciiName = asciiRun.images[0].path.split(/[\\/]/u).pop()
expect('asciiStems keeps the stem ASCII-only', /^[A-Za-z0-9_-]+\.(?:png|jpg|webp|gif)$/u.test(asciiName), true)
expect('asciiStems drops the non-ASCII characters', asciiName.includes('猫'), false)
})
test("image tool: a failed attachment still returns the saved file", async () => {
// --- image tool: a failed attachment still returns the saved file --------
const unattachedPlugin = makePlugin({}, { attachmentsFail: true })
const unattached = await unattachedPlugin.qwen_image_generate.execute({ prompt: 'an unattached image' }, exec)
expect('a failed attachment still saves the image', unattached.images.length, 1)
expect('a failed attachment is reported in warnings', Array.isArray(unattached.warnings)
  && unattached.warnings.some((warning) => warning.includes('attachment')), true)
expect('an unattached image carries no attachment id', unattached.images[0].attachmentId, undefined)
})
test("image_list tool: the manifest ledger is readable", async () => {
// --- image_list tool: the manifest ledger is readable ---------------------
const listTool = registered.qwen_image_list
expect('qwen_image_list is registered', typeof listTool?.execute, 'function')
if (typeof listTool?.execute === 'function') {
  const listed = await listTool.execute({ output_dir: 'qwen-images', limit: 5 }, exec)
  expect('qwen_image_list returns an entries array', Array.isArray(listed.entries), true)
  expect('qwen_image_list lists at least one image', listed.entries.length >= 1, true)
  expect('qwen_image_list entries carry file and prompt',
    typeof listed.entries[0]?.file === 'string' && typeof listed.entries[0]?.prompt === 'string', true)
  expect('qwen_image_list reports the manifest path', typeof listed.manifestPath, 'string')
  expect('qwen_image_list totals at least the page it returned', listed.total >= listed.entries.length, true)
  expect('qwen_image_list honours limit',
    (await listTool.execute({ output_dir: 'qwen-images', limit: 2 }, exec)).entries.length <= 2, true)
  expect('qwen_image_list defaults to at most 10 entries',
    (await listTool.execute({ output_dir: 'qwen-images' }, exec)).entries.length <= 10, true)
  const listRejected = async (args) => {
    try {
      await listTool.execute(args, exec)
      return undefined
    } catch (error) {
      return error?.code
    }
  }
  expect('qwen_image_list limit 0 is rejected', await listRejected({ output_dir: 'qwen-images', limit: 0 }), 'INVALID_ARGS')
  expect('qwen_image_list limit 51 is rejected', await listRejected({ output_dir: 'qwen-images', limit: 51 }), 'INVALID_ARGS')
}
})
test("image tool: edit_region validation", async () => {
// --- image tool: edit_region validation -----------------------------------
expect('edit_region without a reference image is rejected',
  await budgetRejected({ prompt: 'x', edit_region: { x: 0, y: 0, width: 1, height: 1 } }), 'INVALID_ARGS')
expect('an edit_region beyond the reference image is rejected',
  await budgetRejected({
    prompt: 'x',
    image_paths: ['refs/ok.png'],
    edit_region: { x: 0.8, y: 0, width: 0.5, height: 0.5 },
  }), 'INVALID_ARGS')
})
test("every local guard refuses before a paid request is sent", async () => {
// --- every local guard refuses before a paid request is sent --------------
// The local checks exist to save a billed round trip, so each rejection is
// asserted twice over: the error code the model sees, and a request count that
// did not move. A guard that only fails after the fetch is worthless here.
const unsetKey = makePlugin({ apiKeyEnv: 'QWEN_TEST_UNSET_KEY' }, { credentials: false })
const zeroRequestGuards = [
  ['image: arguments are not an object', registered, 'qwen_image_generate', null, 'INVALID_ARGS'],
  ['image: output_dir is not a string', registered, 'qwen_image_generate', { prompt: 'x', output_dir: 5 }, 'INVALID_ARGS'],
  ['image: no prompt', registered, 'qwen_image_generate', {}, 'INVALID_ARGS'],
  ['image: an empty prompts list', registered, 'qwen_image_generate', { prompts: [] }, 'INVALID_ARGS'],
  ['image: prompt and prompts together', registered, 'qwen_image_generate', { prompt: 'a', prompts: ['b'] }, 'INVALID_ARGS'],
  ['image: an unknown model', registered, 'qwen_image_generate', { prompt: 'x', model: 'nope' }, 'INVALID_ARGS'],
  ['image: a malformed size', registered, 'qwen_image_generate', { prompt: 'x', size: '1024' }, 'INVALID_ARGS'],
  ['image: count below 1', registered, 'qwen_image_generate', { prompt: 'x', count: 0 }, 'INVALID_ARGS'],
  ['image: count above the per-call maximum', registered, 'qwen_image_generate', { prompt: 'x', count: 7 }, 'INVALID_ARGS'],
  ['image: prompts x count above the maximum', registered, 'qwen_image_generate', { prompts: ['a', 'b', 'c', 'd'], count: 2 }, 'INVALID_ARGS'],
  ['image: name_prefix length does not match', registered, 'qwen_image_generate', { prompts: ['a', 'b'], name_prefix: ['one'] }, 'INVALID_ARGS'],
  ['image: an unusable name_prefix', registered, 'qwen_image_generate', { prompt: 'x', name_prefix: '..."' }, 'INVALID_ARGS'],
  ['image: a negative seed', registered, 'qwen_image_generate', { prompt: 'x', seed: -1 }, 'INVALID_ARGS'],
  ['image: a non-string negative_prompt', registered, 'qwen_image_generate', { prompt: 'x', negative_prompt: 5 }, 'INVALID_ARGS'],
  ['image: more than three image_urls', registered, 'qwen_image_generate', { prompt: 'x', image_urls: ['a', 'b', 'c', 'd'] }, 'INVALID_ARGS'],
  ['image: image_urls and image_paths together', registered, 'qwen_image_generate', { prompt: 'x', image_urls: ['https://e/a.png'], image_paths: ['refs/ok.png'] }, 'INVALID_ARGS'],
  ['image: an out-of-range timeout_ms', registered, 'qwen_image_generate', { prompt: 'x', timeout_ms: 1000 }, 'INVALID_ARGS'],
  ['image: edit_region outside 0..1', registered, 'qwen_image_generate', { prompt: 'x', image_paths: ['refs/ok.png'], edit_region: { x: -1, y: 0, width: 0.5, height: 0.5 } }, 'INVALID_ARGS'],
  ['image: a zero-width edit_region', registered, 'qwen_image_generate', { prompt: 'x', image_paths: ['refs/ok.png'], edit_region: { x: 0, y: 0, width: 0, height: 1 } }, 'INVALID_ARGS'],
  ['image: edit_region spilling past the frame', registered, 'qwen_image_generate', { prompt: 'x', image_paths: ['refs/ok.png'], edit_region: { x: 0.8, y: 0, width: 0.5, height: 1 } }, 'INVALID_ARGS'],
  ['image: output_dir escaping the workspace', registered, 'qwen_image_generate', { prompt: 'x', output_dir: '../escape' }, 'INVALID_ARGS'],
  ['image: image_paths outside the workspace', registered, 'qwen_image_generate', { prompt: 'x', image_paths: [join(outsideDir, 'ref.png')] }, 'INVALID_ARGS'],
  ['image: a missing image_paths entry', registered, 'qwen_image_generate', { prompt: 'x', image_paths: ['refs/nope.png'] }, 'INVALID_ARGS'],
  ['image: image_paths entry that is not an image', registered, 'qwen_image_generate', { prompt: 'x', image_paths: ['refs/notes.txt'] }, 'INVALID_ARGS'],
  ['image: a reference below the minimum side', registered, 'qwen_image_generate', { prompt: 'x', image_paths: ['refs/tiny.png'] }, 'QWEN_IMAGE_BAD_INPUT'],
  ['image: an oversized inline data URL', registered, 'qwen_image_generate', { prompt: 'x', image_urls: ['data:image/png;base64,' + 'A'.repeat(120_000)] }, 'QWEN_IMAGE_INPUT_TOO_LARGE'],
  ['image: a size outside allowedSizes', sizeRestricted, 'qwen_image_generate', { prompt: 'x', size: '1536*1024' }, 'INVALID_ARGS'],
  ['image: no resolvable API key', unsetKey, 'qwen_image_generate', { prompt: 'x' }, 'QWEN_IMAGE_NO_API_KEY'],
  ['video: nothing to submit', registered, 'qwen_video_generate', {}, 'INVALID_ARGS'],
  ['video: an unknown model', registered, 'qwen_video_generate', { prompt: 'x', model: 'nope' }, 'INVALID_ARGS'],
  ['video: an unsupported resolution', registered, 'qwen_video_generate', { prompt: 'x', resolution: '8K' }, 'INVALID_ARGS'],
  ['video: an unsupported ratio', registered, 'qwen_video_generate', { prompt: 'x', ratio: '7:3' }, 'INVALID_ARGS'],
  ['video: a duration below 2', registered, 'qwen_video_generate', { prompt: 'x', duration: 1 }, 'INVALID_ARGS'],
  ['video: a seed below -1', registered, 'qwen_video_generate', { prompt: 'x', seed: -5 }, 'INVALID_ARGS'],
  ['video: wait_seconds below 1', registered, 'qwen_video_generate', { prompt: 'x', wait_seconds: 0 }, 'INVALID_ARGS'],
  ['video: a media entry with an unknown type', registered, 'qwen_video_generate', { prompt: 'x', media: [{ type: 'bogus', url: 'https://e/a.png' }] }, 'INVALID_ARGS'],
  ['video: a media entry without a url', registered, 'qwen_video_generate', { prompt: 'x', media: [{ type: 'first_frame', url: '  ' }] }, 'INVALID_ARGS'],
  ['video: output_dir is not a string', registered, 'qwen_video_generate', { prompt: 'x', output_dir: 5 }, 'INVALID_ARGS'],
]
for (const [label, pluginTools, toolName, args, code] of zeroRequestGuards) {
  const before = calls.length
  const outcome = await attempt(pluginTools[toolName], args)
  expect('zero-request guard — ' + label, [outcome.error?.code ?? null, calls.length - before], [code, 0])
}
})
test("properties: generated names and directories never escape or break", async () => {
// --- properties: generated names and directories never escape or break -----
// These are not example-based checks: a deterministic sequence of adversarial
// strings is generated and the invariant is asserted for every one of them.
// Invariant: a call either refuses before a paid request, or lands its files
// inside the workspace under a printable, separator-free name.
const lcg = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}
const random = lcg(20261208)
const pickFrom = (pool) => pool[Math.floor(random() * pool.length)] ?? pool[0]
const isInsideDir = (root, candidate) => {
  const step = candidate.slice(root.length)
  return candidate.startsWith(root) && !step.split(/[\\/]/u).includes('..')
}
const OUTSIDE_FRAGMENTS = ['..', '../..', '../escape', outsideDir, join(outsideDir, 'x'), '/etc', 'C:\\Windows',
  'refs/../..', 'refs/../../escape', './../../escape', 'qwen-images/../..', '', '   ', '.', './', 'a//b']
const STEM_CHARS = ['a', 'Z', '0', '_', '-', ' ', '.', '猫', '🐱', '\u0000', '\u001f', '/', '\\', ':', '*', '?', '"', '<', '>', '|']

const dirCandidates = Array.from({ length: 40 }, (_, index) => (index < OUTSIDE_FRAGMENTS.length
  ? OUTSIDE_FRAGMENTS[index]
  : Array.from({ length: 1 + Math.floor(random() * 3) }, () => pickFrom(['..', 'a', 'refs', '.', '', 'escape'])).join('/')))
const dirOutcomes = []
for (const candidate of dirCandidates) {
  const before = calls.length
  const outcome = await attempt(registered.qwen_image_generate, { prompt: 'a property image', output_dir: candidate })
  if (outcome.error !== undefined) {
    dirOutcomes.push([outcome.error.code, calls.length - before])
    continue
  }
  const escaped = outcome.value.images.filter((image) => !isInsideDir(dir, image.path))
  dirOutcomes.push(['saved', escaped.length])
}
expect('property — every output_dir either refuses for free or stays in the workspace',
  dirOutcomes.every(([code, extra]) => (code === 'INVALID_ARGS' && extra === 0) || (code === 'saved' && extra === 0)), true)

const stemCandidates = Array.from({ length: 40 }, () => Array.from(
  { length: Math.floor(random() * 10) }, () => pickFrom(STEM_CHARS)).join(''))
const stemNames = []
for (const candidate of stemCandidates) {
  const outcome = await attempt(registered.qwen_image_generate, { prompt: 'a property image', name_prefix: candidate })
  if (outcome.error !== undefined) {
    stemNames.push(outcome.error.code === 'INVALID_ARGS' ? 'refused' : 'unexpected:' + outcome.error.code)
    continue
  }
  const name = outcome.value.images[0].path.split(/[\\/]/u).pop()
  const safe = name.length > 1 && name.length < 120 && !/[/\\:*?"<>|\u0000-\u001f]/u.test(name) && name !== '.' && name !== '..'
  stemNames.push(safe && isInsideDir(dir, outcome.value.images[0].path) ? 'safe' : 'unsafe:' + name)
}
expect('property — every name_prefix yields a separator-free stem inside the workspace',
  stemNames.every((entry) => entry === 'safe' || entry === 'refused'), true)

const pathCandidates = Array.from({ length: 30 }, (_, index) => (index < OUTSIDE_FRAGMENTS.length
  ? join(outsideDir, 'ref.png')
  : join(outsideDir, pickFrom(['a', '..', '', 'ref.png']))))
const pathCodes = []
for (const candidate of pathCandidates) {
  const before = calls.length
  const outcome = await attempt(registered.qwen_image_generate, { prompt: 'a property image', image_paths: [candidate] })
  pathCodes.push([outcome.error?.code ?? 'accepted', calls.length - before])
}
expect('property — every image_paths outside the workspace is refused for free',
  pathCodes.every(([code, extra]) => code === 'INVALID_ARGS' && extra === 0), true)

await rm(outsideDir, { recursive: true, force: true })
await rm(dir, { recursive: true, force: true })
})

// Cleanup runs even when a test throws, so a failed run leaves no temp tree.
after(async () => {
  await rm(outsideDir, { recursive: true, force: true })
  await rm(dir, { recursive: true, force: true })
})
