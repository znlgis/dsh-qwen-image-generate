/**
 * Unit tests for the `qwen_image_list` tool: it must read a hand-editable JSONL
 * ledger defensively, since a truncated line is a normal thing to find there.
 */

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerListTool } from '../src/tools/list.js'

const root = await mkdtemp(join(tmpdir(), 'qwen-list-'))
after(async () => {
  await rm(root, { recursive: true, force: true })
})

/** Register the tool and return it, with a ctx whose session directory is `root`. */
const makeTool = (config = {}) => {
  const tools = {}
  const ctx = {
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => root } : undefined),
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
  }
  registerListTool(ctx, { outputDir: '', ...config })
  return tools.qwen_image_list
}
const exec = { agent: { id: 'a', options: {}, session: {} }, signal: undefined }
const writeManifest = async (name, lines) => {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, '.manifest.jsonl'), lines.join('\n') + '\n')
  return 'qwen-images'.replace('qwen-images', name)
}

test('the tool registers with a schema and a renderer', () => {
  const tool = makeTool()
  assert.equal(tool.name, 'qwen_image_list')
  assert.equal(typeof tool.execute, 'function')
  assert.deepEqual(tool.presentCall(), { card: 'generic', title: 'List generated files', kind: 'other' })
  // Reading the ledger touches no shared state, so concurrent calls are safe.
  assert.equal(tool.isConcurrencySafe(), true)
})

test('an absent manifest reports an empty ledger', async () => {
  const tool = makeTool()
  const result = await tool.execute({ output_dir: 'nothing-here' }, exec)
  assert.deepEqual(result, { directory: join(root, 'nothing-here'), entries: [], total: 0 })
})

test('a manifest is read newest-last with every recorded field', async () => {
  const name = await writeManifest('recorded', [
    JSON.stringify({ kind: 'image', file: '/a.png', prompt: 'a cat', model: 'm', createdAt: '2026-01-01', width: 10, height: 20, bytes: 30 }),
    '',
    JSON.stringify({ file: '/b.mp4' }),
  ])
  const result = await makeTool().execute({ output_dir: name }, exec)
  assert.equal(result.total, 2)
  assert.equal(result.manifestPath, join(root, name, '.manifest.jsonl'))
  assert.deepEqual(result.entries[0], {
    kind: 'image', file: '/a.png', prompt: 'a cat', model: 'm', createdAt: '2026-01-01', width: 10, height: 20, bytes: 30,
  })
  // A record without a kind is an image, and absent fields stay absent.
  assert.deepEqual(result.entries[1], { kind: 'image', file: '/b.mp4' })
})

test('a truncated or hand-edited line is skipped without hiding the rest', async () => {
  const name = await writeManifest('broken', [
    JSON.stringify({ file: '/a.png' }),
    '{"file": "/half',
    JSON.stringify({ file: '/c.png' }),
  ])
  const result = await makeTool().execute({ output_dir: name }, exec)
  assert.equal(result.total, 2)
  assert.deepEqual(result.entries.map((entry) => entry.file), ['/a.png', '/c.png'])
})

test('non-string and non-integer fields are dropped from the entry', async () => {
  const name = await writeManifest('typed', [
    JSON.stringify({ file: '/a.png', prompt: 5, model: '  ', createdAt: null, width: 1.5, height: '20', bytes: 30 }),
  ])
  const entry = (await makeTool().execute({ output_dir: name }, exec)).entries[0]
  assert.deepEqual(entry, { kind: 'image', file: '/a.png', bytes: 30 })
})

test('limit returns only the newest entries and is validated', async () => {
  const name = await writeManifest('many', Array.from({ length: 6 }, (_, index) => JSON.stringify({ file: '/' + index + '.png' })))
  const tool = makeTool()
  assert.deepEqual((await tool.execute({ output_dir: name, limit: 2 }, exec)).entries.map((entry) => entry.file), ['/4.png', '/5.png'])
  assert.equal((await tool.execute({ output_dir: name }, exec)).entries.length, 6)
  for (const limit of [0, 51, 1.5, '5']) {
    await assert.rejects(() => tool.execute({ output_dir: name, limit }, exec), (error) => error.code === 'INVALID_ARGS')
  }
})

test('the renderer prints files, or says the ledger is empty', async () => {
  const tool = makeTool()
  const empty = tool.output.render({}, { directory: '/d', entries: [], total: 0 })
  assert.equal(empty[0].text.includes('(no entries)'), true)
  const filled = tool.output.render({}, {
    directory: '/d',
    total: 2,
    entries: [{ kind: 'image', file: '/a.png', model: 'm' }, { kind: 'video', file: '/b.mp4' }],
  })
  assert.equal(filled[0].text.includes('- [image] /a.png (m)'), true)
  assert.equal(filled[0].text.includes('- [video] /b.mp4'), true)
  assert.deepEqual(tool.output.presentationMeta({}, { entries: [{ file: '/a.png' }] }), { paths: ['/a.png'] })
})

test('an unreadable manifest surfaces the real failure', async () => {
  const tool = makeTool()
  const directory = join(root, 'as-directory')
  await mkdir(join(directory, '.manifest.jsonl'), { recursive: true })
  await assert.rejects(() => tool.execute({ output_dir: 'as-directory' }, exec), (error) => error.code !== 'ENOENT')
})
