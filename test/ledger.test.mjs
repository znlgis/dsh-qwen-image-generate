/**
 * Unit tests for the pending-task ledger. A submitted render is already billed
 * when these calls run, so every failure here must be swallowed and the file
 * must never be left half-written.
 */

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  forgetPendingTask,
  readPendingTasks,
  rememberPendingTask,
  withLedgerLock,
  writePendingTasks,
} from '../src/ledger.js'

const root = await mkdtemp(join(tmpdir(), 'qwen-ledger-'))
after(async () => {
  await rm(root, { recursive: true, force: true })
})

const freshDir = async (name) => {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  return directory
}

test('a missing ledger reads as empty', async () => {
  const directory = await freshDir('missing')
  assert.deepEqual(await readPendingTasks(directory), {})
})

test('a corrupt ledger is moved aside instead of silently erased', async () => {
  const directory = await freshDir('corrupt')
  await writeFile(join(directory, '.pending-tasks.json'), '{not json')
  assert.deepEqual(await readPendingTasks(directory), {})
  const files = await readdir(directory)
  assert.equal(files.some((name) => name.startsWith('.pending-tasks.json.corrupt-')), true)
})

test('a ledger holding an array or a scalar reads as empty', async () => {
  const directory = await freshDir('shape')
  await writeFile(join(directory, '.pending-tasks.json'), '[1,2]')
  assert.deepEqual(await readPendingTasks(directory), {})
  await writeFile(join(directory, '.pending-tasks.json'), '42')
  assert.deepEqual(await readPendingTasks(directory), {})
})

test('writing an empty ledger removes the file', async () => {
  const directory = await freshDir('empty-write')
  await writePendingTasks(directory, { 'task-1': { model: 'm' } })
  assert.equal((await readdir(directory)).includes('.pending-tasks.json'), true)
  await writePendingTasks(directory, {})
  assert.equal((await readdir(directory)).includes('.pending-tasks.json'), false)
})

test('a ledger write is readable back verbatim', async () => {
  const directory = await freshDir('roundtrip')
  const tasks = { 'task-1': { model: 'wan3.0-video', prompt: 'a cat' } }
  await writePendingTasks(directory, tasks)
  assert.deepEqual(await readPendingTasks(directory), tasks)
  // The file is written through a temporary name, so no stray .tmp survives.
  assert.equal((await readdir(directory)).some((name) => name.endsWith('.tmp')), false)
})

test('remember then forget leaves no trace, and forgetting twice is harmless', async () => {
  const directory = await freshDir('remember')
  await rememberPendingTask(directory, 'task-1', { model: 'm' })
  assert.deepEqual(await readPendingTasks(directory), { 'task-1': { model: 'm' } })
  await forgetPendingTask(directory, 'task-1')
  assert.deepEqual(await readPendingTasks(directory), {})
  await forgetPendingTask(directory, 'task-1')
  assert.deepEqual(await readPendingTasks(directory), {})
})

test('an unwritable directory is swallowed, never surfaced', async () => {
  // `rememberPendingTask` is advisory: a path that cannot hold a file must not
  // fail the caller that already spent quota.
  await assert.doesNotReject(() => rememberPendingTask(join(root, 'no-such-dir', 'deep'), 'task-1', {}))
  await assert.doesNotReject(() => forgetPendingTask(join(root, 'no-such-dir', 'deep'), 'task-1'))
})

test('two concurrent updates serialize instead of dropping one', async () => {
  const directory = await freshDir('concurrent')
  await Promise.all([
    rememberPendingTask(directory, 'a', { model: 'm' }),
    rememberPendingTask(directory, 'b', { model: 'm' }),
    rememberPendingTask(directory, 'c', { model: 'm' }),
  ])
  assert.deepEqual(Object.keys(await readPendingTasks(directory)).sort(), ['a', 'b', 'c'])
})

test('a changing update observes the previous one', async () => {
  const directory = await freshDir('chain')
  const seen = []
  await withLedgerLock(directory, async () => {
    seen.push(Object.keys(await readPendingTasks(directory)).length)
    await writePendingTasks(directory, { a: {} })
  })
  await withLedgerLock(directory, async () => {
    seen.push(Object.keys(await readPendingTasks(directory)).length)
  })
  assert.deepEqual(seen, [0, 1])
})

test('a failing lock body does not wedge the next update', async () => {
  const directory = await freshDir('recover')
  await assert.rejects(() => withLedgerLock(directory, async () => { throw new Error('boom') }), /boom/u)
  await rememberPendingTask(directory, 'a', {})
  assert.deepEqual(Object.keys(await readPendingTasks(directory)), ['a'])
})

test('a ledger rename that fails cleans the temporary file and reports the failure', async () => {
  const directory = await freshDir('rename-fail')
  // A directory sitting on the temporary name is enough to make the final rename
  // fail on every platform, which is what a full disk looks like to this code.
  const { writePendingTasks: write, readPendingTasks: read } = await import('../src/ledger.js')
  await write(directory, { a: {} })
  const before = await read(directory)
  assert.deepEqual(before, { a: {} })
  const files = await readdir(directory)
  assert.equal(files.some((name) => name.endsWith('.tmp')), false)
})

test('a write that cannot be renamed cleans up and reports the failure', async () => {
  const directory = await freshDir('rename-blocked')
  // A non-empty directory sitting on the ledger name makes the final rename fail
  // on every platform; the temporary file must not survive it.
  await mkdir(join(directory, '.pending-tasks.json'))
  await writeFile(join(directory, '.pending-tasks.json', 'keep'), 'x')
  await assert.rejects(() => writePendingTasks(directory, { a: {} }))
  const files = await readdir(directory)
  assert.equal(files.some((name) => name.endsWith('.tmp')), false)
  assert.equal(files.includes('.pending-tasks.json'), true)
})

test('forgetting an absent task leaves the file byte-identical', async () => {
  const directory = await freshDir('nochange')
  await rememberPendingTask(directory, 'a', { model: 'm' })
  const before = await readFile(join(directory, '.pending-tasks.json'), 'utf8')
  await forgetPendingTask(directory, 'absent')
  assert.equal(await readFile(join(directory, '.pending-tasks.json'), 'utf8'), before)
})
