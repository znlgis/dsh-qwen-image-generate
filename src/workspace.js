/**
 * Everything that touches the disk: the session directory, the containment rules
 * that keep generated files inside it, unique file names and the JSONL manifest.
 *
 * @module dsh-qwen-image/workspace
 */

import { appendFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative as relativePath, resolve as resolvePath, sep } from 'node:path'
import { MANIFEST_FILE } from './config.js'
import { ImageArgsError, QwenImageError } from './errors.js'
import { isNonBlankString } from './util.js'

/** Resolve the session's working directory without failing the tool when absent. */
export async function sessionDirectory(ctx, exec) {
  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory !== undefined && exec.agent !== undefined) {
    try {
      return await workingDirectory.ensure(exec.agent, exec.signal)
    } catch {
      // Fall through to the recorded header and process defaults.
    }
  }
  const recorded = exec.agent?.session?.header?.cwd
  return isNonBlankString(recorded) ? recorded : process.cwd()
}

/** Whether `candidate` stays under `root`, across separators and letter case. */
export function isInside(root, candidate) {
  const step = relativePath(resolvePath(root), resolvePath(candidate))
  if (step === '') return true
  if (isAbsolute(step)) return false
  return step.split(sep)[0] !== '..'
}

/** The real path of the nearest existing ancestor, or undefined when unreachable. */
export async function realAncestor(path) {
  let current = resolvePath(path)
  for (let step = 0; step < 64; step += 1) {
    try {
      return await realpath(current)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return undefined
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
}

/**
 * Whether `candidate` is lexically inside `root` and still inside it after
 * every existing symlink/junction on the way is resolved: a link planted in the
 * workspace must not redirect generated files outside it.
 */
export async function resolvesInside(root, candidate) {
  if (!isInside(root, candidate)) return false
  const [realRoot, realCandidate] = await Promise.all([realAncestor(root), realAncestor(candidate)])
  // An unreachable ancestor leaves only the lexical check to go on.
  if (realRoot === undefined || realCandidate === undefined) return true
  return isInside(realRoot, realCandidate)
}

/**
 * Pick the directory generated files land in: an explicit argument, then the
 * configured `outputDir`, then `leaf` under the session directory.
 */
export async function outputDirectory(ctx, configured, requested, exec, leaf) {
  const session = await sessionDirectory(ctx, exec)
  const resolveAgainstSession = (value) => (isAbsolute(value) ? value : resolvePath(session, value))
  const explicit = isNonBlankString(requested) ? requested.trim() : undefined
  if (explicit !== undefined) {
    const target = resolveAgainstSession(explicit)
    // The model chooses this directory, so keep it inside the workspace: a
    // stray absolute path — or a link inside the workspace pointing out of it —
    // must not drop generated files into the system tree.
    if (!await resolvesInside(session, target)) {
      throw new ImageArgsError(`output_dir must stay inside the session workspace (${session}); got "${explicit}"`)
    }
    return target
  }
  const fallback = isNonBlankString(configured) ? configured.trim() : undefined
  return fallback === undefined ? join(session, leaf) : resolveAgainstSession(fallback)
}

/**
 * Write bytes to a free file name. The timestamp only resolves to the second, so
 * two calls that start together would otherwise overwrite each other; the
 * exclusive create makes the choice atomic and a collision moves to the next
 * suffix instead of clobbering the first file.
 */
export async function writeUniqueFile(directory, stem, extension, data) {
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const path = join(directory, attempt === 1 ? stem + extension : stem + '-' + attempt + extension)
    try {
      await writeFile(path, data, { flag: 'wx' })
      return path
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  throw new QwenImageError('could not find a free file name in ' + directory, 'QWEN_IMAGE_NAME_CONFLICT')
}

/**
 * Append one batch of records to the output directory's JSONL manifest. One
 * append per batch keeps concurrent calls from interleaving their lines.
 */
export async function appendManifest(directory, entries) {
  const file = join(directory, MANIFEST_FILE)
  await appendFile(file, entries.map((entry) => JSON.stringify(entry)).join(String.fromCharCode(10)) + String.fromCharCode(10))
  return file
}

/** Whether the calling model route accepts image content. */
export async function routeAcceptsImages(ctx, exec) {
  const llm = ctx.get('llm')
  if (llm === undefined || exec.agent === undefined) return false
  const routed = exec.agent.session?.requestHeader?.()?.config
  const provider = routed?.provider ?? exec.agent.options?.provider
  const model = routed?.model ?? exec.agent.options?.model
  if (provider === undefined || model === undefined) return false
  try {
    const info = await llm.resolveModelInfo(provider, model, exec.signal)
    return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
  } catch {
    return false
  }
}
