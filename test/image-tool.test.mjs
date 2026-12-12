/**
 * Unit tests for the `qwen_image_generate` tool entry: the branches that only
 * exist at the edges of a real call — an over-long budget, an over-long prompt, a
 * manifest that cannot be written, and the presentation metadata.
 */

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { DEFAULT_TIMEOUT_MS, MAX_PROMPT_CHARS } from '../src/config.js'

const root = await mkdtemp(join(tmpdir(), 'qwen-image-tool-'))
const realFetch = globalThis.fetch
after(async () => {
  globalThis.fetch = realFetch
  await rm(root, { recursive: true, force: true })
})

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

/** Register the tools against a stub ctx rooted at a fresh directory. */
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
  apply(ctx, config)
  return { tools, directory }
}
const exec = { agent: { id: 'a', options: {}, session: {} }, signal: undefined }

/** Answer a generation request with one image, or with a chosen failure. */
const serve = (handler) => {
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    // The image download carries no request body; only the generation call does.
    if (!init?.body || target.startsWith('data:')) {
      return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    }
    const answer = handler(JSON.parse(init.body), target)
    if (answer instanceof Response) return answer
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}
const oneImage = (source = 'https://cdn/a.png') => ({
  request_id: 'r-1',
  usage: { output_width: 1024, output_height: 1024 },
  output: { rewrite_status: 'not_use', choices: [{ message: { content: [{ image: source }] } }] },
})

test('a budget above the configured default is reported without being rejected', async () => {
  const { tools } = await makeTools('budget')
  serve(() => oneImage())
  const result = await tools.qwen_image_generate.execute({ prompt: 'a cat', timeout_ms: DEFAULT_TIMEOUT_MS + 60_000 }, exec)
  assert.equal(Array.isArray(result.warnings), true)
  assert.equal(result.warnings.some((warning) => warning.includes('longer than the configured default')), true)
})

test('a single over-long prompt is warned about', async () => {
  const { tools } = await makeTools('long')
  serve(() => oneImage())
  const prompt = 'x'.repeat(MAX_PROMPT_CHARS + 10)
  const result = await tools.qwen_image_generate.execute({ prompt }, exec)
  assert.equal(result.warnings.some((warning) => warning.includes('may truncate')), true)
})

test('one over-long prompt in a list warns once and stops scanning', async () => {
  const { tools } = await makeTools('long-list')
  serve(() => oneImage())
  const prompt = 'x'.repeat(MAX_PROMPT_CHARS + 10)
  const result = await tools.qwen_image_generate.execute({ prompts: ['short', prompt, prompt] }, exec)
  assert.equal(result.warnings.filter((warning) => warning.includes('may truncate')).length, 1)
})

test('a manifest that cannot be written is a warning, not a failure', async () => {
  const { tools, directory } = await makeTools('no-manifest')
  serve(() => oneImage())
  // Turn the manifest path into a directory so the append has to fail. The
  // default leaf is `qwen-images` under the session directory.
  await mkdir(join(directory, 'qwen-images', '.manifest.jsonl'), { recursive: true })
  const result = await tools.qwen_image_generate.execute({ prompt: 'a cat' }, exec)
  assert.equal(result.images.length, 1)
  assert.equal(result.warnings.some((warning) => warning.includes('manifest could not be written')), true)
})

test('the presentation metadata describes the call without running it', async () => {
  const { tools } = await makeTools('present')
  const tool = tools.qwen_image_generate
  assert.deepEqual(tool.presentCall({ prompt: 'a cat', size: '512*512', model: 'wan2.7-image' }), {
    card: 'generic',
    title: 'Generate image (wan2.7-image)',
    kind: 'other',
    rawInput: { prompt: 'a cat', size: '512*512' },
  })
  const fallback = tool.presentCall({ prompts: ['a', 'b'] })
  assert.equal(fallback.title, 'Generate image (wan2.7-image-pro)')
  assert.equal(fallback.rawInput.prompt, 'a / b')
  assert.equal(fallback.rawInput.size, '1024*1024')
  assert.equal(tool.presentCall(null).rawInput.prompt, undefined)
})

test('a batch that fails entirely reports the first failure', async () => {
  const { tools } = await makeTools('all-fail')
  serve(() => new Response(JSON.stringify({ message: 'size rejected' }), { status: 400, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(
    () => tools.qwen_image_generate.execute({ prompt: 'a cat' }, exec),
    (error) => error.code === 'QWEN_IMAGE_REQUEST_FAILED',
  )
})

test('an empty answer with no images is its own code', async () => {
  const { tools } = await makeTools('empty')
  serve(() => ({ request_id: 'r-1', output: { choices: [] } }))
  await assert.rejects(
    () => tools.qwen_image_generate.execute({ prompt: 'a cat' }, exec),
    (error) => error.code === 'QWEN_IMAGE_NO_IMAGE',
  )
})

test('a failing prompt in a batch keeps its sibling and names the prompt', async () => {
  const { tools } = await makeTools('partial')
  serve((body) => {
    const text = body.input.messages[0].content.at(-1).text
    if (text.includes('refused')) return new Response(JSON.stringify({ message: 'prompt rejected' }), { status: 400, headers: { 'content-type': 'application/json' } })
    return oneImage()
  })
  const result = await tools.qwen_image_generate.execute({ prompts: ['a kite', 'refused lantern'] }, exec)
  assert.equal(result.images.length, 1)
  const warning = result.warnings.find((entry) => entry.includes('failed'))
  assert.equal(warning.includes('refused lantern'), true)
})

test('a failed download keeps its siblings and is reported per source', async () => {
  const { tools } = await makeTools('download-partial')
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target === 'https://cdn/broken.png') return new Response('gone', { status: 404 })
    if (!init?.body) return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    const body = JSON.parse(init.body)
    const text = body.input.messages[0].content.at(-1).text
    return new Response(JSON.stringify({
      request_id: 'r',
      usage: {},
      output: { choices: [{ message: { content: [{ image: text.includes('broken') ? 'https://cdn/broken.png' : 'https://cdn/ok.png' }] } }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const result = await tools.qwen_image_generate.execute({ prompts: ['an ok image', 'a broken one'] }, exec)
  assert.equal(result.images.length, 1)
  assert.equal(result.warnings.some((warning) => warning.includes('could not be downloaded')), true)
})

test('every download failing is a failure, not an empty success', async () => {
  const { tools } = await makeTools('download-all-fail')
  globalThis.fetch = async (url, init) => {
    if (!init?.body) return new Response('gone', { status: 500 })
    return new Response(JSON.stringify(oneImage('https://cdn/gone.png')), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  await assert.rejects(
    () => tools.qwen_image_generate.execute({ prompt: 'a cat' }, exec),
    (error) => error.code === 'QWEN_IMAGE_DOWNLOAD_FAILED' && error.message.includes('no image could be saved'),
  )
})

test('a refused attachment still saves the file and explains itself', async () => {
  const directory = join(root, 'attach')
  await mkdir(directory, { recursive: true })
  const tools = {}
  const ctx = {
    get: (service) => {
      if (service === 'credentials') return { resolve: async () => ({ value: 'sk-test' }) }
      if (service === 'workingDirectory') return { ensure: async () => directory }
      if (service === 'attachments') return { saveImage: async () => { throw new Error('the store refused it') } }
      if (service === 'llm') return { resolveModelInfo: async () => ({ inputModalities: ['image'] }) }
      return undefined
    },
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
  }
  apply(ctx, {})
  serve(() => oneImage())
  const execWithRoute = { agent: { id: 'a', options: {}, session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } }, signal: undefined }
  const result = await tools.qwen_image_generate.execute({ prompt: 'a cat' }, execWithRoute)
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].attachmentId, undefined)
  assert.equal(result.warnings.some((warning) => warning.includes('could not be attached')), true)
})

test('a name prefix list names each slot and a single prefix numbers them', async () => {
  const list = await makeTools('prefix-list')
  serve((body) => oneImage())
  const listed = await list.tools.qwen_image_generate.execute({ prompts: ['a', 'b'], name_prefix: ['cat', 'dog'] }, exec)
  assert.deepEqual(listed.images.map((image) => image.path.split(/[\\/]/u).pop()), ['cat.png', 'dog.png'])

  const single = await makeTools('prefix-single')
  const numbered = await single.tools.qwen_image_generate.execute({ prompts: ['a', 'b'], name_prefix: 'cat' }, exec)
  assert.deepEqual(numbered.images.map((image) => image.path.split(/[\\/]/u).pop()), ['cat_01.png', 'cat_02.png'])
})

test('a rejected batch count falls back to single requests', async () => {
  const { tools } = await makeTools('batch-fallback')
  let batchCalls = 0
  serve((body) => {
    if (body.parameters.n !== undefined) {
      batchCalls += 1
      return new Response(JSON.stringify({ message: 'batch size not supported' }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    return oneImage()
  })
  const result = await tools.qwen_image_generate.execute({ prompt: 'a cat', count: 3 }, exec)
  assert.equal(batchCalls, 1)
  assert.equal(result.images.length, 3)
  assert.equal(result.warnings.some((warning) => warning.includes('fell back to single requests')), true)
})

test('the renderer emits one image block per attached file and keeps warnings last', async () => {
  const { tools } = await makeTools('render-attached')
  const blocks = tools.qwen_image_generate.output.render({}, {
    model: 'wan2.7-image-pro',
    images: [
      { path: '/a/cat.png', width: 512, height: 256, bytes: 10, mediaType: 'image/webp', attachmentId: 'sha256:1', attachmentBytes: 12 },
      { path: '/a/dog.png' },
    ],
    warnings: ['one note'],
  })
  assert.equal(blocks[0].text.includes('1. /a/cat.png (512x256px)'), true)
  assert.equal(blocks[1].type, 'image')
  assert.deepEqual(blocks[1].attachment, { attachmentId: 'sha256:1', mediaType: 'image/webp', bytes: 12, width: 512, height: 256, name: 'cat.png' })
  assert.equal(blocks.length, 3)
  assert.equal(blocks[2].text.includes('one note'), true)
  // The unattached file contributes no block, and its missing fields fall back.
  const bare = tools.qwen_image_generate.output.render({}, { model: 'm', images: [{ path: '/a/x.png', attachmentId: 'id' }] })
  assert.deepEqual(bare[1].attachment, { attachmentId: 'id', mediaType: 'image/png', bytes: 0, width: 0, height: 0, name: 'x.png' })
  assert.deepEqual(tools.qwen_image_generate.output.presentationMeta({}, { images: [{ path: '/a/x.png' }] }), { paths: ['/a/x.png'] })
})

test('a batch where every single-request fallback also fails surfaces the first reason', async () => {
  const { tools } = await makeTools('fallback-fail')
  serve((body) => new Response(JSON.stringify({ message: 'batch size not supported' }), { status: 400, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(
    () => tools.qwen_image_generate.execute({ prompt: 'a cat', count: 2 }, exec),
    (error) => error.code === 'QWEN_IMAGE_REQUEST_FAILED',
  )
})

test('a cancelled call reports cancellation even when a sibling batch succeeded', async () => {
  const { tools } = await makeTools('cancelled')
  const controller = new AbortController()
  serve((body) => {
    if (body.input.messages[0].content.at(-1).text.includes('slow')) {
      controller.abort()
      const error = new Error('the wait was cancelled')
      error.name = 'AbortError'
      throw error
    }
    return oneImage()
  })
  await assert.rejects(
    () => tools.qwen_image_generate.execute({ prompts: ['fast one', 'slow one'] }, { agent: exec.agent, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  )
})

test('a long prompt in a failed batch is shortened in the warning', async () => {
  const { tools } = await makeTools('long-excerpt')
  const long = 'y'.repeat(60)
  serve((body) => {
    const text = body.input.messages[0].content.at(-1).text
    if (text.includes('yyy')) return new Response(JSON.stringify({ message: 'prompt rejected' }), { status: 400, headers: { 'content-type': 'application/json' } })
    return oneImage()
  })
  const result = await tools.qwen_image_generate.execute({ prompts: ['a kite', long] }, exec)
  const warning = result.warnings.find((entry) => entry.includes('failed'))
  assert.equal(warning.includes('...'), true)
  assert.ok(!warning.includes('y'.repeat(45)), 'the excerpt must be shortened')
})

test('a round-trip records the manifest entry the list tool reads back', async () => {
  const { tools, directory } = await makeTools('manifest')
  serve(() => ({ ...oneImage(), output: { rewrite_status: 'on', choices: [{ message: { content: [{ image: 'https://cdn/a.png' }] } }] } }))
  const result = await tools.qwen_image_generate.execute({ prompt: 'a cat', seed: 7 }, exec)
  assert.equal(result.rewriteStatus, 'on')
  const rows = (await readFile(join(directory, 'qwen-images', '.manifest.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'image')
  assert.equal(rows[0].seed, 7)
  assert.equal(rows[0].prompt, 'a cat')
  const listed = await tools.qwen_image_list.execute({ output_dir: 'qwen-images' }, exec)
  assert.equal(listed.total, 1)
  assert.equal(listed.entries[0].file, result.images[0].path)
})
