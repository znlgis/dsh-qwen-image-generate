/**
 * Property tests. Each property states an invariant that must hold for every
 * input a deterministic generator can produce, not just for hand-picked cases:
 * a counterexample is printed with the seed that produced it, so a failure is
 * reproducible.
 */

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dataUrlDimensions,
  dataUrlOf,
  extensionOf,
  sanitizeFileStem,
  sizeForShape,
  sniffMediaType,
} from '../src/media.js'
import { appendManifest, isInside, writeUniqueFile } from '../src/workspace.js'
import { SIZE_PRESETS } from '../src/config.js'

/** A small deterministic generator: the same seed always yields the same stream. */
const makeRng = (seed) => {
  let state = seed >>> 0
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (pool) => pool[Math.floor(next() * pool.length)],
    // One draw per position: joining the whole alphabet `length` times would
    // silently multiply the size of every generated sample by the alphabet.
    string: (alphabet, length) => Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join(''),
  }
}

const SAMPLES = 200
const ALPHABET = 'aZ09_- .:/\\*?"<>|\u0000\u001f猫🐱'
const rng = makeRng(20261208)
const strings = Array.from({ length: SAMPLES }, () => rng.string(ALPHABET, rng.int(0, 40)))

after(async () => {
  // nothing to clean up: the generators are pure
})

test('property: a sanitized stem always names one file component', () => {
  for (const input of strings) {
    const stem = sanitizeFileStem(input)
    if (stem === undefined) continue
    assert.ok(stem.length > 0 && stem.length <= 60, JSON.stringify(input))
    assert.doesNotMatch(stem, /[/\\:*?"<>|]/u, JSON.stringify(input))
    assert.doesNotMatch(stem, /[\u0000-\u001f]/u, JSON.stringify(input))
    assert.notEqual(stem, '.')
    assert.notEqual(stem, '..')
    assert.doesNotMatch(stem, /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu, JSON.stringify(input))
  }
})

test('property: sanitizing an already-sanitized stem changes nothing', () => {
  // The cap is part of the contract, so a stem shorter than it is a fixed point:
  // re-cleaning cannot reintroduce a separator or a reserved name. A stem that
  // was truncated can lose a trailing "_" on the second pass, which is why the
  // generated inputs here stay under the cap.
  for (const input of strings) {
    const once = sanitizeFileStem(input)
    if (once === undefined || once.length >= 60) continue
    assert.equal(sanitizeFileStem(once), once, JSON.stringify(input))
  }
  // The same claim holds for stems that only the ASCII mode could shorten.
  for (const input of strings) {
    const once = sanitizeFileStem(input, true)
    if (once === undefined || once.length >= 60) continue
    assert.equal(sanitizeFileStem(once, true), once, JSON.stringify(input))
  }
})

test('property: the ASCII mode never leaks a non-ASCII byte', () => {
  for (const input of strings) {
    const stem = sanitizeFileStem(input, true)
    if (stem === undefined) continue
    assert.match(stem, /^[\x20-\x7e]+$/u, JSON.stringify(input))
  }
})

test('property: a sanitized stem is never longer than the cap, whatever the input', () => {
  for (const input of strings) {
    const stem = sanitizeFileStem(input.repeat(3))
    if (stem === undefined) continue
    assert.ok(stem.length <= 60)
  }
})

test('property: size derivation only answers with a known preset', () => {
  for (let i = 0; i < SAMPLES; i += 1) {
    const width = rng.int(1, 4096)
    const height = rng.int(1, 4096)
    const preset = sizeForShape(width, height)
    if (preset === undefined) continue
    assert.ok(SIZE_PRESETS.includes(preset), width + 'x' + height + ' -> ' + preset)
  }
})

test('property: a derived size stays within the documented shape tolerance', () => {
  for (let i = 0; i < SAMPLES; i += 1) {
    const width = rng.int(1, 4096)
    const height = rng.int(1, 4096)
    const preset = sizeForShape(width, height)
    if (preset === undefined) continue
    const [presetWidth, presetHeight] = preset.split('*').map(Number)
    const error = Math.abs(Math.log((presetWidth / presetHeight) / (width / height)))
    assert.ok(error <= Math.log(1.04) + 1e-9, width + 'x' + height + ' -> ' + preset)
  }
})

test('property: shape derivation is scale invariant', () => {
  for (let i = 0; i < SAMPLES; i += 1) {
    const width = rng.int(1, 900)
    const height = rng.int(1, 900)
    const factor = rng.int(1, 4)
    if (width * factor > 100_000 || height * factor > 100_000) continue
    assert.equal(sizeForShape(width * factor, height * factor), sizeForShape(width, height), width + 'x' + height)
  }
})

test('property: an unusable size never derives one', () => {
  const bad = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]
  for (const value of bad) {
    assert.equal(sizeForShape(value, 100), undefined, String(value))
    assert.equal(sizeForShape(100, value), undefined, String(value))
  }
})

test('property: every media type maps to an extension of its own family', () => {
  const types = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime', 'application/octet-stream']
  for (const type of types) {
    const extension = extensionOf(type)
    assert.match(extension, /^\.[a-z0-9]+$/u, type)
    if (type.startsWith('video/')) assert.ok(!extension.startsWith('.p'), type + ' -> ' + extension)
  }
})

test('property: extension lookup agrees for every image type the sniffer can return', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)])
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)])
  const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(32)])
  const webp = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8X', 'latin1'), Buffer.alloc(32)])
  for (const bytes of [png, jpeg, gif, webp]) {
    const type = sniffMediaType(bytes)
    assert.ok(type !== undefined)
    assert.ok(['.png', '.jpg', '.gif', '.webp'].includes(extensionOf(type)), type)
  }
})

test('property: containment is reflexive and transitive on generated paths', () => {
  const root = join(process.cwd(), 'workspace-root')
  for (let i = 0; i < SAMPLES; i += 1) {
    const segments = Array.from({ length: rng.int(0, 4) }, () => rng.pick(['a', 'b', 'c', 'd']))
    const path = join(root, ...segments)
    assert.equal(isInside(root, path), true, path)
    assert.equal(isInside(path, path), true, path)
    assert.equal(isInside(root, join(path, 'deeper')), true, path)
  }
})

test('property: a parent is never inside its own child', () => {
  const root = join(process.cwd(), 'workspace-root')
  for (let i = 0; i < SAMPLES; i += 1) {
    const child = join(root, rng.pick(['a', 'b', 'c']), rng.pick(['x', 'y']))
    assert.equal(isInside(child, root), false, child)
  }
})

test('property: a sibling directory is never inside the workspace', () => {
  const root = join(process.cwd(), 'workspace-root')
  for (let i = 0; i < SAMPLES; i += 1) {
    const sibling = join(process.cwd(), 'other-root', rng.pick(['a', 'b']))
    assert.equal(isInside(root, sibling), false, sibling)
  }
})

test('property: data URL round-trips preserve every byte', () => {
  for (let i = 0; i < 50; i += 1) {
    const bytes = Buffer.from(Array.from({ length: rng.int(1, 64) }, () => rng.int(0, 255)))
    const url = dataUrlOf(bytes, 'image/png')
    assert.deepEqual(Buffer.from(url.split(',')[1], 'base64'), bytes)
  }
})

test('property: an unrecognised payload never yields dimensions', () => {
  for (let i = 0; i < SAMPLES; i += 1) {
    const bytes = Buffer.from(Array.from({ length: rng.int(0, 24) }, () => rng.int(0, 255)))
    if (sniffMediaType(bytes) !== undefined) continue
    const url = dataUrlOf(bytes, 'image/png')
    assert.equal(dataUrlDimensions(url), undefined, bytes.toString('hex'))
  }
})

test('property: unique file names stay unique across a generated batch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-props-'))
  try {
    await mkdir(directory, { recursive: true })
    const written = []
    for (let i = 0; i < 25; i += 1) {
      written.push(await writeUniqueFile(directory, rng.pick(['cat', 'dog', 'bird']), '.png', Buffer.from(String(i))))
    }
    assert.equal(new Set(written).size, written.length)
    for (const path of written) {
      assert.equal(isInside(directory, path), true, path)
      assert.equal((await readFile(path, 'utf8')).length > 0, true)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('property: the manifest round-trips any JSON-serialisable record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-manifest-'))
  try {
    await mkdir(directory, { recursive: true })
    const records = Array.from({ length: 10 }, (_, index) => ({
      file: 'f' + index + '.png',
      kind: rng.pick(['image', 'video']),
      bytes: rng.int(1, 4096),
      prompt: rng.string('abc ÿ猫 ', rng.int(0, 20)),
    }))
    for (const record of records) await appendManifest(directory, [record])
    const text = await readFile(join(directory, '.manifest.jsonl'), 'utf8')
    const parsed = text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line))
    assert.deepEqual(parsed, records)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('property: a stem round-trips through the file system unchanged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-stem-'))
  try {
    await mkdir(directory, { recursive: true })
    let written = 0
    for (const input of strings.slice(0, 40)) {
      const stem = sanitizeFileStem(input, true)
      if (stem === undefined) continue
      const path = await writeUniqueFile(directory, stem, '.png', Buffer.from('x'))
      assert.equal(path.split(/[\\/]/u).pop().startsWith(stem), true, path)
      assert.equal(isInside(directory, path), true, path)
      written += 1
    }
    assert.ok(written > 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('property: a plain name passes through the sanitizer unchanged', () => {
  // Letters, digits, "-" and "_" are the only characters the sanitizer keeps
  // verbatim; underscore padding at either end is stripped, so the generator
  // never starts or ends with one.
  for (let i = 0; i < SAMPLES; i += 1) {
    const core = rng.string('abcdefghijklmnopqrstuvwxyz0123456789', rng.int(1, 40))
    const suffix = rng.string('abcdefghijklmnopqrstuvwxyz', rng.int(0, 10))
    // Stay under the 60-character cap: past it the sanitizer truncates, and that
    // is a different property (`a sanitized stem is never longer than the cap`).
    const candidate = core + '-' + suffix
    assert.equal(sanitizeFileStem(candidate), candidate, candidate)
  }
})
