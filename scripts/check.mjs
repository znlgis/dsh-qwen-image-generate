#!/usr/bin/env node
/**
 * Syntax gate for every entry point and module. `node --check` takes one file at
 * a time, and the npm script has to work on Windows too, so the file list is
 * walked here instead of relying on shell globbing.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const walk = (directory) => {
  // A directory that does not exist yet (an early commit, a trimmed checkout)
  // contributes nothing rather than failing the gate.
  try {
    return scan(directory)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}
const scan = (directory) => readdirSync(directory, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)]))
  .filter((file) => file.endsWith('.js') || file.endsWith('.mjs'))

const files = ['index.js', '_e2e.mjs', 'scripts/check.mjs', ...walk('src'), ...walk('test')]
for (const file of files) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' })
console.log('checked ' + files.length + ' files')
