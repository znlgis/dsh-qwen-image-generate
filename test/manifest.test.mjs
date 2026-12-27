/**
 * Package manifest contract for the DSH release this plugin targets.
 *
 * DSH refuses a bundle whose engines.dsh rejects the running version, so these
 * checks keep the declared range, the release version and the packaged bundle
 * resources in step with the compatibility claim documented in README/CHANGELOG.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

test('the manifest targets the DSH 0.4 line and names its release', () => {
  assert.equal(manifest.version, '1.8.0')
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.1')
  assert.equal(manifest.engines.node, '>=20')
})

test('the bundle patch points at this package and its config row', async () => {
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  const patch = await readFile(join(root, manifest.dsh.bundle.patch), 'utf8')
  assert.match(patch, new RegExp('id: dsh-qwen-image-generate'))
  assert.match(patch, new RegExp('name: ' + JSON.stringify(manifest.name)))
})

test('runtime, locales, icon and patch are exported and packaged', async () => {
  assert.equal(manifest.exports['.'], './' + manifest.main)
  assert.equal(manifest.exports['./package.json'], './package.json')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './' + manifest.icon)
  for (const entry of ['index.js', 'src/', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'CHANGELOG.md']) {
    assert.equal(manifest.files.includes(entry), true, entry + ' must be packaged')
  }
  await stat(join(root, 'index.js'))
  await stat(join(root, 'icon.svg'))
  for (const locale of ['en', 'zh']) {
    const messages = JSON.parse(await readFile(join(root, 'locale', locale + '.json'), 'utf8'))
    assert.equal(typeof messages.meta.title, 'string')
    assert.equal(messages.meta.title.length > 0, true)
    assert.equal(messages.meta.description.length > 0, true)
  }
})
