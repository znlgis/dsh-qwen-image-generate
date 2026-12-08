#!/usr/bin/env node
/**
 * Coverage gate. The numbers are printed for a human, and the line threshold is
 * enforced so a change that stops exercising the guards fails here instead of in
 * production. `--experimental-test-coverage` is stable from Node 22 on; older
 * runtimes still run the suite, they just cannot report branches.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

/** Every `*.test.mjs` under `test/`; the glob is expanded here so it works on Windows too. */
const testFiles = readdirSync('test')
  .filter((name) => name.endsWith('.test.mjs'))
  .map((name) => 'test/' + name)
  .sort()

const MIN_LINE_COVERAGE = 90
const MIN_BRANCH_COVERAGE = 90
const MIN_FUNCTION_COVERAGE = 90

let output
try {
  output = execFileSync(process.execPath, [
    '--test', '--experimental-test-coverage', '--test-reporter=spec', ...testFiles,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
} catch (error) {
  // A failing test suite is reported by its own output, not by the gate.
  process.stdout.write(error.stdout ?? '')
  process.stderr.write(error.stderr ?? '')
  process.exit(1)
}

process.stdout.write(output)
const totals = /all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/u.exec(output)
if (totals === null) {
  console.error('coverage: could not read the totals row; treating it as a failure')
  process.exit(1)
}
const [, line, branch, funcs] = totals
console.log('coverage: lines ' + line + '% branches ' + branch + '% functions ' + funcs + '%')
let failed = false
if (Number(line) < MIN_LINE_COVERAGE) {
  console.error('coverage: line coverage ' + line + '% is below the ' + MIN_LINE_COVERAGE + '% floor')
  failed = true
}
if (Number(branch) < MIN_BRANCH_COVERAGE) {
  console.error('coverage: branch coverage ' + branch + '% is below the ' + MIN_BRANCH_COVERAGE + '% floor')
  failed = true
}
if (Number(funcs) < MIN_FUNCTION_COVERAGE) {
  console.error('coverage: function coverage ' + funcs + '% is below the ' + MIN_FUNCTION_COVERAGE + '% floor')
  failed = true
}

// A totals-only floor hides a weak file behind a strong one, so every file is
// held to the same branch floor. The summary row is skipped (it has no path).
const FILE_ROW = /^ℹ\s+(\S+\.js)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/u
for (const row of output.split('\n')) {
  const match = FILE_ROW.exec(row.trimEnd())
  if (match === null) continue
  const [, file, , fileBranch, fileFuncs] = match
  if (Number(fileBranch) < MIN_BRANCH_COVERAGE) {
    console.error('coverage: ' + file + ' branch coverage ' + fileBranch + '% is below the ' + MIN_BRANCH_COVERAGE + '% floor')
    failed = true
  }
  if (Number(fileFuncs) < MIN_FUNCTION_COVERAGE) {
    console.error('coverage: ' + file + ' function coverage ' + fileFuncs + '% is below the ' + MIN_FUNCTION_COVERAGE + '% floor')
    failed = true
  }
}
if (failed) process.exit(1)
console.log('coverage: every file clears the ' + MIN_BRANCH_COVERAGE + '% branch and '
  + MIN_FUNCTION_COVERAGE + '% function floors')
