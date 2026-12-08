/**
 * Unit tests for the HTTP surface: provider-message formatting, the 400
 * classification, key resolution, bounded body reads, the two download paths and
 * the three endpoint calls. `fetch` is replaced per test, so nothing here
 * touches the network.
 */

import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyBadRequest,
  downloadImage,
  downloadVideo,
  imageEntriesOf,
  parseJsonBody,
  providerMessage,
  queryVideoTask,
  readBodyLimited,
  requestGeneration,
  resolveApiKey,
  submitVideoTask,
} from '../src/http.js'
import { QwenImageError } from '../src/errors.js'

const realFetch = globalThis.fetch
const realEnvKey = 'QWEN_HTTP_TEST_KEY'
beforeEach(() => {
  globalThis.fetch = realFetch
  delete process.env[realEnvKey]
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env[realEnvKey]
})

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})
const textResponse = (text, status) => new Response(text, { status })
const coded = (code, status) => Object.assign(new Error(code), { code, status })

test('a provider message names the status and keeps a request id', () => {
  assert.equal(providerMessage('', 500), 'HTTP 500')
  assert.equal(providerMessage('  ', 502), 'HTTP 502')
  assert.equal(providerMessage(JSON.stringify({ message: 'bad size', request_id: 'r-1' }), 400), 'HTTP 400: bad size (request_id r-1)')
  assert.equal(providerMessage(JSON.stringify({ error: { message: 'expired', request_id: 'r-2' } }), 401), 'HTTP 401: expired (request_id r-2)')
  assert.equal(providerMessage(JSON.stringify({ code: 'InvalidParameter' }), 400), 'HTTP 400: InvalidParameter')
})

test('a non-JSON or shapeless body is kept as bounded text', () => {
  assert.equal(providerMessage('plain failure', 503), 'HTTP 503: plain failure')
  assert.equal(providerMessage(JSON.stringify({ other: 1 }), 400), 'HTTP 400: {"other":1}')
  const long = 'x'.repeat(1000)
  assert.equal(providerMessage(long, 500).length, 'HTTP 500: '.length + 400)
})

test('only a 400 with a reference-image sentence is reclassified', () => {
  const original = new QwenImageError('wrapped', 'QWEN_IMAGE_REQUEST_FAILED', 400)
  assert.equal(classifyBadRequest('anything', original, 500), original)
  assert.equal(classifyBadRequest('the reference image is unreadable', original, 400).code, 'QWEN_IMAGE_BAD_INPUT')
  assert.equal(classifyBadRequest('image payload too large', original, 400).code, 'QWEN_IMAGE_INPUT_TOO_LARGE')
  assert.equal(classifyBadRequest('size must be 1024*1024', original, 400), original)
  assert.equal(classifyBadRequest(undefined, original, 400), original)
})

test('the credential store wins over the environment', async () => {
  process.env[realEnvKey] = 'sk-from-env'
  const ctx = { get: () => ({ resolve: async () => ({ value: 'sk-from-store' }) }) }
  assert.equal(await resolveApiKey(ctx, realEnvKey), 'sk-from-store')
})

test('a refused or empty credential falls back to the environment', async () => {
  process.env[realEnvKey] = '  sk-from-env  '
  const refused = { get: () => ({ resolve: async () => { throw new Error('denied') } }) }
  assert.equal(await resolveApiKey(refused, realEnvKey), 'sk-from-env')
  const empty = { get: () => ({ resolve: async () => ({ value: '   ' }) }) }
  assert.equal(await resolveApiKey(empty, realEnvKey), 'sk-from-env')
  const missing = { get: () => ({ resolve: async () => undefined }) }
  assert.equal(await resolveApiKey(missing, realEnvKey), 'sk-from-env')
})

test('without a key anywhere the failure names the reference', async () => {
  const ctx = { get: () => undefined }
  await assert.rejects(
    () => resolveApiKey(ctx, realEnvKey),
    (error) => error.code === 'QWEN_IMAGE_NO_API_KEY' && error.message.includes(realEnvKey),
  )
})

test('a stated Content-Length over the cap is refused before reading', async () => {
  const response = new Response('x', { headers: { 'content-length': '9999' } })
  await assert.rejects(
    () => readBodyLimited(response, 10, 'the file', 'maxBytes', 'TOO_LARGE'),
    (error) => error.code === 'TOO_LARGE' && error.message.includes('maxBytes'),
  )
})

test('a body without a stream is buffered and checked against the cap', async () => {
  const noBody = { headers: new Map(), body: null, arrayBuffer: async () => new ArrayBuffer(4) }
  assert.equal((await readBodyLimited(noBody, 10, 'f', 'k', 'C')).byteLength, 4)
  const tooBig = { headers: new Map(), body: null, arrayBuffer: async () => new ArrayBuffer(64) }
  await assert.rejects(() => readBodyLimited(tooBig, 10, 'f', 'k', 'C'), (error) => error.code === 'C')
})

test('a streamed body stops as soon as the cap is crossed', async () => {
  const chunks = [new Uint8Array(6), new Uint8Array(6), new Uint8Array(6)]
  let cancelled = false
  let index = 0
  const stream = { getReader: () => ({ read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }), cancel: async () => { cancelled = true }, releaseLock: () => {} }) }
  const response = { headers: new Map(), body: stream }
  await assert.rejects(() => readBodyLimited(response, 10, 'f', 'k', 'C'), (error) => error.code === 'C')
  assert.equal(cancelled, true)
})

test('a streamed body under the cap is concatenated in order', async () => {
  const chunks = [new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5])]
  let index = 0
  const stream = { getReader: () => ({ read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }), cancel: async () => {}, releaseLock: () => {} }) }
  const data = await readBodyLimited({ headers: new Map(), body: stream }, 100, 'f', 'k', 'C')
  assert.deepEqual([...data], [1, 2, 3, 4, 5])
})

test('an image data URL is decoded and sniffed', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)])
  const { data, mediaType } = await downloadImage('data:image/png;base64,' + png.toString('base64'), undefined, 1024)
  assert.equal(mediaType, 'image/png')
  assert.equal(data.byteLength, png.byteLength)
})

test('a malformed or oversized data URL is refused', async () => {
  await assert.rejects(() => downloadImage('data:image/png;base64', undefined, 10), (error) => error.code === 'QWEN_IMAGE_BAD_RESPONSE')
  await assert.rejects(() => downloadImage('data:image/png,AAAA', undefined, 10), (error) => error.code === 'QWEN_IMAGE_BAD_RESPONSE')
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)])
  await assert.rejects(() => downloadImage('data:image/png;base64,' + png.toString('base64'), undefined, 8), (error) => error.code === 'QWEN_IMAGE_DOWNLOAD_TOO_LARGE')
  await assert.rejects(() => downloadImage('data:image/png;base64,' + Buffer.from('nope').toString('base64'), undefined, 1024), (error) => error.code === 'QWEN_IMAGE_BAD_RESPONSE')
})

test('an image download uses the declared type when it is an image', async () => {
  globalThis.fetch = async () => new Response(new Uint8Array([9, 9]), { headers: { 'content-type': 'image/webp' } })
  const { mediaType } = await downloadImage('https://cdn/x', undefined, 1024)
  assert.equal(mediaType, 'image/webp')
})

test('an image download falls back to the signature when the type is generic', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)])
  globalThis.fetch = async () => new Response(png, { headers: { 'content-type': 'application/octet-stream' } })
  assert.equal((await downloadImage('https://cdn/x', undefined, 1024)).mediaType, 'image/png')
})

test('an image download rejects a non-image body and a refused response', async () => {
  globalThis.fetch = async () => new Response('nope', { headers: { 'content-type': 'text/plain' } })
  await assert.rejects(() => downloadImage('https://cdn/x', undefined, 1024), (error) => error.code === 'QWEN_IMAGE_DOWNLOAD_FAILED')
  globalThis.fetch = async () => new Response('gone', { status: 404 })
  await assert.rejects(() => downloadImage('https://cdn/x', undefined, 1024), (error) => error.code === 'QWEN_IMAGE_DOWNLOAD_FAILED' && error.status === 404)
})

test('a video download wraps a network failure and sniffs the container', async () => {
  globalThis.fetch = async () => { throw new Error('socket closed') }
  await assert.rejects(() => downloadVideo('https://cdn/v', undefined, 1024), (error) => error.code === 'QWEN_VIDEO_NETWORK')
  globalThis.fetch = async () => { const error = new Error('cancelled'); error.name = 'AbortError'; throw error }
  await assert.rejects(() => downloadVideo('https://cdn/v', undefined, 1024), (error) => error.name === 'AbortError')
})

test('a video download rejects an empty body and identifies mp4 by default', async () => {
  globalThis.fetch = async () => new Response(new Uint8Array(0), { headers: { 'content-type': 'video/mp4' } })
  await assert.rejects(() => downloadVideo('https://cdn/v', undefined, 1024), (error) => error.code === 'QWEN_VIDEO_DOWNLOAD_FAILED')
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1')])
  globalThis.fetch = async () => new Response(mp4, { headers: { 'content-type': 'application/octet-stream' } })
  const downloaded = await downloadVideo('https://cdn/v', undefined, 1024)
  assert.equal(downloaded.mediaType, 'video/mp4')
})

test('the generation request states only the parameters that were given', async () => {
  let seen
  globalThis.fetch = async (url, init) => { seen = JSON.parse(init.body); return jsonResponse({ output: { choices: [] } }) }
  await requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'qwen-image-3.0-pro', prompt: 'a cat', size: '1024*1024', count: 2, negativePrompt: 'blur', seed: 7, watermark: true, promptExtend: false, signal: undefined })
  assert.equal(seen.model, 'qwen-image-3.0-pro')
  assert.equal(seen.parameters.size, '1024*1024')
  assert.equal(seen.parameters.n, 2)
  assert.equal(seen.parameters.negative_prompt, 'blur')
  assert.equal(seen.parameters.seed, 7)
  assert.equal(seen.parameters.watermark, true)
  assert.equal(seen.parameters.prompt_extend, false)
  assert.equal(seen.input.messages[0].content.at(-1).text, 'a cat')
})

test('a single image count and an off-series negative prompt are not sent as fields', async () => {
  let seen
  globalThis.fetch = async (url, init) => { seen = JSON.parse(init.body); return jsonResponse({ output: { choices: [] } }) }
  await requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'wan2.7-image-pro', prompt: 'a cat', count: 1, negativePrompt: 'blur', images: ['data:x'], signal: undefined })
  assert.equal(seen.parameters.n, undefined)
  assert.equal(seen.parameters.negative_prompt, undefined)
  assert.equal(seen.parameters.size, undefined)
  assert.equal(seen.input.messages[0].content[0].image, 'data:x')
})

test('an edit region is expressed in the prompt text', async () => {
  let seen
  globalThis.fetch = async (url, init) => { seen = JSON.parse(init.body); return jsonResponse({ output: { choices: [] } }) }
  await requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'wan2.7-image-pro', prompt: 'a cat', editRegion: { x: 0, y: 0.5, width: 1, height: 0.5 }, signal: undefined })
  const text = seen.input.messages[0].content.at(-1).text
  assert.ok(text.includes('x=0.000'))
  assert.ok(text.includes('y=0.500'))
  assert.ok(text.includes('width=1.000'))
})

test('a refused generation maps every documented status', async () => {
  globalThis.fetch = async () => jsonResponse({ message: 'expired', request_id: 'r' }, 401)
  await assert.rejects(() => requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), (error) => error.code === 'QWEN_IMAGE_FORBIDDEN')
  globalThis.fetch = async () => jsonResponse({ message: 'slow down' }, 429)
  await assert.rejects(() => requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), (error) => error.code === 'QWEN_IMAGE_REQUEST_FAILED' && error.status === 429)
  globalThis.fetch = async () => jsonResponse({ message: 'reference image invalid' }, 400)
  await assert.rejects(() => requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), (error) => error.code === 'QWEN_IMAGE_BAD_INPUT')
  globalThis.fetch = async () => jsonResponse({ message: 'size rejected' }, 400)
  await assert.rejects(() => requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), (error) => error.code === 'QWEN_IMAGE_REQUEST_FAILED')
})

test('a network failure and a non-JSON answer are reported apart', async () => {
  globalThis.fetch = async () => { throw new Error('offline') }
  await assert.rejects(() => requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), (error) => error.code === 'QWEN_IMAGE_NETWORK')
  globalThis.fetch = async () => { const error = new Error('cancelled'); error.name = 'AbortError'; throw error }
  await assert.rejects(() => requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), (error) => error.name === 'AbortError')
  globalThis.fetch = async () => textResponse('not json', 200)
  await assert.rejects(() => requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), (error) => error.code === 'QWEN_IMAGE_BAD_RESPONSE')
})

test('a successful generation returns the parsed body', async () => {
  globalThis.fetch = async () => jsonResponse({ request_id: 'r-9', output: { choices: [] } })
  assert.deepEqual(await requestGeneration({ baseUrl: 'https://e', apiKey: 'k', model: 'm', prompt: 'p', signal: undefined }), { request_id: 'r-9', output: { choices: [] } })
})

test('image entries are collected across every choice and part', () => {
  const body = { output: { rewrite_status: 'on', choices: [{ message: { content: [{ image: ' a ' }, { text: 'x' }, { image: '' }] } }, { message: { content: [{ image: 'b' }] } }] } }
  assert.deepEqual(imageEntriesOf(body), { images: ['a', 'b'], rewriteStatus: 'on' })
  assert.deepEqual(imageEntriesOf({}), { images: [], rewriteStatus: undefined })
  assert.deepEqual(imageEntriesOf({ output: { choices: [{ message: {} }] } }), { images: [], rewriteStatus: undefined })
})

test('a video submission reports every refusal and needs a task id', async () => {
  globalThis.fetch = async () => jsonResponse({ message: 'nope' }, 403)
  await assert.rejects(() => submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), (error) => error.code === 'QWEN_VIDEO_REQUEST_FAILED' && error.message.includes('not authorized'))
  globalThis.fetch = async () => jsonResponse({ message: 'slow' }, 429)
  await assert.rejects(() => submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), (error) => error.message.includes('rate limit'))
  globalThis.fetch = async () => jsonResponse({ message: 'bad' }, 400)
  await assert.rejects(() => submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), (error) => error.message.includes('rejected'))
  globalThis.fetch = async () => jsonResponse({ message: 'teapot' }, 418)
  await assert.rejects(() => submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), (error) => error.code === 'QWEN_VIDEO_REQUEST_FAILED')
  globalThis.fetch = async () => jsonResponse({ output: {} }, 200)
  await assert.rejects(() => submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), (error) => error.code === 'QWEN_VIDEO_BAD_RESPONSE')
})

test('a video submission returns the trimmed task id', async () => {
  globalThis.fetch = async () => jsonResponse({ output: { task_id: '  task-1  ' } })
  assert.equal(await submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), 'task-1')
})

test('a video submission separates network and cancellation failures', async () => {
  globalThis.fetch = async () => { throw new Error('offline') }
  await assert.rejects(() => submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), (error) => error.code === 'QWEN_VIDEO_NETWORK')
  globalThis.fetch = async () => { const error = new Error('stop'); error.name = 'TimeoutError'; throw error }
  await assert.rejects(() => submitVideoTask({ baseUrl: 'https://v', apiKey: 'k', model: 'm', input: {}, parameters: {}, signal: undefined }), (error) => error.name === 'TimeoutError')
})

test('a task query keeps a Retry-After hint and reports refusals', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'busy' }), { status: 429, headers: { 'retry-after': '2' } })
  await assert.rejects(() => queryVideoTask('https://v/tasks/1', 'k', undefined), (error) => error.code === 'QWEN_VIDEO_QUERY_FAILED' && error.retryAfterMs === 2000)
  globalThis.fetch = async () => new Response('plain', { status: 500 })
  await assert.rejects(() => queryVideoTask('https://v/tasks/1', 'k', undefined), (error) => error.retryAfterMs === undefined)
})

test('a task query parses its body and separates failures', async () => {
  globalThis.fetch = async () => jsonResponse({ output: { task_status: 'RUNNING' } })
  assert.equal((await queryVideoTask('https://v/tasks/1', 'k', undefined)).output.task_status, 'RUNNING')
  globalThis.fetch = async () => { throw new Error('offline') }
  await assert.rejects(() => queryVideoTask('https://v/tasks/1', 'k', undefined), (error) => error.code === 'QWEN_VIDEO_NETWORK')
  globalThis.fetch = async () => { const error = new Error('stop'); error.name = 'AbortError'; throw error }
  await assert.rejects(() => queryVideoTask('https://v/tasks/1', 'k', undefined), (error) => error.name === 'AbortError')
  globalThis.fetch = async () => textResponse('nope', 200)
  await assert.rejects(() => queryVideoTask('https://v/tasks/1', 'k', undefined), (error) => error.code === 'QWEN_VIDEO_BAD_RESPONSE')
})

test('parseJsonBody reports the endpoint it was parsing', () => {
  assert.deepEqual(parseJsonBody('{"a":1}', 'the thing'), { a: 1 })
  assert.throws(() => parseJsonBody('nope', 'the thing'), (error) => error.code === 'QWEN_VIDEO_BAD_RESPONSE' && error.message.includes('the thing'))
  assert.throws(() => parseJsonBody('nope', 'the thing'), /not JSON/u)
})
