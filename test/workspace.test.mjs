/**
 * Unit tests for the workspace module: session directory resolution, containment
 * (lexical and after symlinks), unique file names, the JSONL manifest, and the
 * model-route check that decides whether images can be shown inline.
 */

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  appendManifest,
  isInside,
  outputDirectory,
  realAncestor,
  resolvesInside,
  routeAcceptsImages,
  sessionDirectory,
  writeUniqueFile,
} from '../src/workspace.js'
import { MANIFEST_FILE } from '../src/config.js'

const root = await mkdtemp(join(tmpdir(), 'qwen-workspace-'))
const outside = await mkdtemp(join(tmpdir(), 'qwen-outside-'))
await writeFile(join(outside, 'ref.png'), 'png')
after(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

/** A ctx stub whose working directory resolves to `value`, or throws. */
const ctxWith = (value, options = {}) => ({
  get: (name) => {
    if (name !== 'workingDirectory') return undefined
    return {
      ensure: async () => {
        if (options.fails === true) throw new Error('no workspace')
        return value
      },
    }
  },
})
const execWith = (agent = { id: 'a', options: {}, session: {} }) => ({ agent, signal: undefined })

test('the session directory comes from the working-directory service', async () => {
  assert.equal(await sessionDirectory(ctxWith(root), execWith()), root)
})

test('a failing working-directory service falls back to the recorded header', async () => {
  const exec = execWith({ id: 'a', options: {}, session: { header: { cwd: outside } } })
  assert.equal(await sessionDirectory(ctxWith(root, { fails: true }), exec), outside)
})

test('with nothing recorded the session directory is the process cwd', async () => {
  const exec = execWith({ id: 'a', options: {}, session: {} })
  assert.equal(await sessionDirectory(ctxWith(root, { fails: true }), exec), process.cwd())
  assert.equal(await sessionDirectory({ get: () => undefined }, { signal: undefined }), process.cwd())
})

test('containment is lexical and treats the root itself as inside', () => {
  assert.equal(isInside(root, root), true)
  assert.equal(isInside(root, join(root, 'a')), true)
  assert.equal(isInside(root, join(root, 'a', 'b')), true)
  assert.equal(isInside(root, join(root, '..')), false)
  assert.equal(isInside(root, join(root, '..', 'elsewhere')), false)
  assert.equal(isInside(join(root, 'a'), root), false)
})

test('a path that resolves outside through a link is refused', async () => {
  const link = join(root, 'link-out')
  let linked = false
  try {
    await symlink(outside, link, 'dir')
    linked = true
  } catch {
    // Windows without developer mode refuses symlinks; the lexical tests still run.
  }
  assert.equal(await resolvesInside(root, join(root, 'sub')), true)
  assert.equal(await resolvesInside(root, join(root, '..')), false)
  if (linked) {
    assert.equal(await resolvesInside(root, join(link, 'ref.png')), false)
    assert.equal(await resolvesInside(root, link), false)
  }
})

test('a missing path resolves to its nearest existing ancestor', async () => {
  // The walk climbs until a directory exists: on POSIX that is always the root,
  // which is why the result is a real prefix rather than "undefined". The
  // invariant that matters is that whatever comes back is an existing directory
  // the requested path sits under.
  const ghost = process.platform === 'win32' ? 'Q:\\nowhere\\deep' : '/nonexistent-ghost/deep'
  const ancestor = await realAncestor(ghost)
  if (ancestor === undefined) {
    // Windows: an unreachable drive has no existing ancestor at all.
    assert.equal(process.platform, 'win32')
  } else {
    const stats = await stat(ancestor)
    assert.equal(stats.isDirectory(), true)
    assert.equal(isInside(ancestor, resolve(ghost)), true)
  }
  // Either way the lexical check decides, and the child is inside.
  assert.equal(await resolvesInside(ghost, join(ghost, 'child')), true)
})

test('output_dir wins over the configured default and the leaf', async () => {
  const ctx = ctxWith(root)
  const exec = execWith()
  assert.equal(await outputDirectory(ctx, '', 'explicit', exec, 'qwen-images'), join(root, 'explicit'))
  assert.equal(await outputDirectory(ctx, 'configured', undefined, exec, 'qwen-images'), join(root, 'configured'))
  assert.equal(await outputDirectory(ctx, '', undefined, exec, 'qwen-images'), join(root, 'qwen-images'))
  // A blank request is not an explicit one.
  assert.equal(await outputDirectory(ctx, '', '   ', exec, 'qwen-images'), join(root, 'qwen-images'))
})

test('an absolute output_dir inside the workspace is accepted as given', async () => {
  const target = join(root, 'absolute')
  assert.equal(await outputDirectory(ctxWith(root), '', target, execWith(), 'leaf'), target)
})

test('an output_dir outside the workspace is refused with an actionable message', async () => {
  await assert.rejects(
    () => outputDirectory(ctxWith(root), '', outside, execWith(), 'leaf'),
    (error) => error.code === 'INVALID_ARGS' && /inside the session workspace/u.test(error.message),
  )
})

test('writeUniqueFile never overwrites: a collision gets the next suffix', async () => {
  const directory = join(root, 'unique')
  await mkdir(directory, { recursive: true })
  const first = await writeUniqueFile(directory, 'cat', '.png', Buffer.from('one'))
  const second = await writeUniqueFile(directory, 'cat', '.png', Buffer.from('two'))
  assert.equal(first, join(directory, 'cat.png'))
  assert.equal(second, join(directory, 'cat-2.png'))
  assert.equal(await readFile(second, 'utf8'), 'two')
})

test('writeUniqueFile surfaces a non-collision failure unchanged', async () => {
  const missing = join(root, 'missing-parent', 'nested')
  await assert.rejects(
    () => writeUniqueFile(missing, 'cat', '.png', Buffer.from('x')),
    (error) => error.code === 'ENOENT',
  )
})

test('the manifest is one JSONL line per entry, appended in order', async () => {
  const directory = join(root, 'manifest')
  await mkdir(directory, { recursive: true })
  const file = await appendManifest(directory, [{ file: 'a.png', kind: 'image' }])
  assert.equal(file, join(directory, MANIFEST_FILE))
  await appendManifest(directory, [{ file: 'b.png', kind: 'video' }])
  const rows = (await readFile(file, 'utf8')).split('\n').filter((line) => line !== '')
  assert.equal(rows.length, 2)
  assert.deepEqual(JSON.parse(rows[0]), { file: 'a.png', kind: 'image' })
  assert.deepEqual(JSON.parse(rows[1]), { file: 'b.png', kind: 'video' })
})

test('writeUniqueFile gives up after the name space is exhausted', async () => {
  const directory = join(root, 'exhausted')
  await mkdir(directory, { recursive: true })
  // Fill every name the writer would try (the plain stem plus suffixes 2..50).
  await writeFile(join(directory, 'cat.png'), 'x')
  for (let attempt = 2; attempt <= 50; attempt += 1) {
    await writeFile(join(directory, 'cat-' + attempt + '.png'), 'x')
  }
  await assert.rejects(
    () => writeUniqueFile(directory, 'cat', '.png', Buffer.from('y')),
    (error) => error.code === 'QWEN_IMAGE_NAME_CONFLICT',
  )
})

test('the ancestor walk terminates at the root instead of looping', async () => {
  // A path deep enough that the climb has to repeat: the walk must end at an
  // existing directory (or report "unreachable") rather than spin or throw.
  const deep = process.platform === 'win32'
    ? 'Q:\\no-such-volume\\a\\b\\c\\d'
    : '/no-such-volume/a/b/c/d'
  const ancestor = await realAncestor(deep)
  if (ancestor !== undefined) {
    assert.equal((await stat(ancestor)).isDirectory(), true)
    assert.equal(isInside(ancestor, resolve(deep)), true)
    // On POSIX the walk always lands on the root, whose parent is itself.
    if (process.platform !== 'win32') assert.equal(resolve(ancestor), resolve('/'))
  }
})

test('the route check answers false when the services are absent', async () => {
  assert.equal(await routeAcceptsImages({ get: () => undefined }, execWith()), false)
  assert.equal(await routeAcceptsImages({ get: () => ({ resolveModelInfo: async () => ({ inputModalities: ['image'] }) }) }, { agent: undefined }), false)
})

test('the route check reads the routed model and its modalities', async () => {
  const llm = { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) }
  const ctx = { get: () => llm }
  const exec = execWith({ id: 'a', options: { provider: 'p', model: 'm' }, session: { requestHeader: () => ({ config: { provider: 'r', model: 'n' } }) } })
  assert.equal(await routeAcceptsImages(ctx, exec), true)
  assert.equal(await routeAcceptsImages({ get: () => ({ resolveModelInfo: async () => ({ inputModalities: ['text'] }) }) }, exec), false)
  assert.equal(await routeAcceptsImages({ get: () => ({ resolveModelInfo: async () => ({}) }) }, exec), false)
})

test('the route check falls back to the agent model and survives a failure', async () => {
  const exec = execWith({ id: 'a', options: { provider: 'p', model: 'm' }, session: {} })
  assert.equal(await routeAcceptsImages({ get: () => ({ resolveModelInfo: async () => ({ inputModalities: ['image'] }) }) }, exec), true)
  assert.equal(await routeAcceptsImages({ get: () => ({ resolveModelInfo: async () => { throw new Error('unknown model') } }) }, exec), false)
  assert.equal(await routeAcceptsImages({ get: () => ({ resolveModelInfo: async () => ({ inputModalities: ['image'] }) }) }, execWith({ id: 'a', options: { provider: 'p' }, session: {} })), false)
})
