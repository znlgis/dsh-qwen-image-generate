#!/usr/bin/env node
/**
 * Run every `*.test.mjs` under `test/`.
 *
 * `node --test "test/*.test.mjs"` relies on Node expanding that glob itself,
 * which only arrived in a later major than the 20 this package supports; on Node
 * 20 the pattern is taken as a literal path and the run fails with "Could not
 * find ...". Leaving the quotes off would hand the job to the shell, which does
 * not expand globs under cmd.exe. So the list is built here and passed as
 * arguments, exactly like scripts/check.mjs does for the syntax gate.
 *
 * Extra arguments are forwarded, which is how `npm test -- --watch` works.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const files = readdirSync('test')
  .filter((name) => name.endsWith('.test.mjs'))
  .map((name) => 'test/' + name)
  .sort()

if (files.length === 0) {
  console.error('test: no *.test.mjs files under test/')
  process.exit(1)
}

const args = ['--test', ...files, ...process.argv.slice(2)]
try {
  execFileSync(process.execPath, args, { stdio: 'inherit' })
} catch (error) {
  // The runner already printed why; pass its status through unchanged.
  process.exit(typeof error.status === 'number' ? error.status : 1)
}
