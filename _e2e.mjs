#!/usr/bin/env node
/**
 * One-off end-to-end check for @dsh-gis/dsh-qwen-image-generate.
 *
 * Runs two real Token Plan calls against the same endpoint the plugin uses:
 *   1. text-to-image with wan2.7-image-pro at 1280*720
 *   2. reference-image edit: a 512x288 PNG generated in memory, sent as a data URL
 *
 * The API key is read from DASHSCOPE_API_KEY (environment) or from the refs
 * block of the DSH credentials file. It is never printed: only its length and
 * a 4-character prefix/suffix mask appear in the logs and the JSON summary.
 *
 * Usage:
 *   node _e2e.mjs --dry-run        validate the key and both payloads, no network
 *   node _e2e.mjs                  run both calls and download the images
 *   node _e2e.mjs --only=text      run only the text-to-image call
 *   node _e2e.mjs --only=edit      run only the reference-edit call
 *   node _e2e.mjs --verbose        per-request progress on stderr
 *
 * Options:
 *   --dry-run              validate key and payloads, make no network calls
 *   --only=text|edit|both  restrict the real run (default: both)
 *   --prompt=...           override the text-to-image prompt
 *   --edit-prompt=...      override the reference-edit prompt
 *   --out=tmp-e2e          download directory (default: tmp-e2e next to this file)
 *   --timeout=60000        per-request timeout in milliseconds
 *   --verbose              per-request progress on stderr
 *   --help                 show this help
 *
 * Exit code: 0 when every requested step succeeded, 1 otherwise.
 * The final JSON summary goes to stdout; progress lines go to stderr.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const ENDPOINT = 'https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation'
const DEFAULT_MODEL = 'wan2.7-image-pro'
const DEFAULT_SIZE = '1280*720'
const REFERENCE_WIDTH = 512
const REFERENCE_HEIGHT = 288
const CREDENTIAL_ENV = 'DASHSCOPE_API_KEY'
const CREDENTIAL_FILE = process.env.DSH_CREDENTIALS_FILE || join(homedir(), '.dsh', '.credentials.yaml')
const DEFAULT_OUT_DIR = 'tmp-e2e'
const REPO_ROOT = dirname(fileURLToPath(import.meta.url))
const DEFAULT_TIMEOUT_MS = 60000
const MAX_IMAGE_BYTES = 64 * 1024 * 1024
const MAX_INPUT_DATA_URL_CHARS = 100000
const TEXT_PROMPT = 'A quiet alpine lake at sunrise with snow mountains reflected in the water, photorealistic'
const EDIT_PROMPT = 'Repaint this reference as a warm watercolor postcard while keeping the composition'

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = {
    dryRun: false,
    only: 'both',
    prompt: TEXT_PROMPT,
    editPrompt: EDIT_PROMPT,
    outDir: DEFAULT_OUT_DIR,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    verbose: false,
    help: false,
  }
  for (const entry of argv) {
    const arg = String(entry)
    if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--verbose') args.verbose = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (arg.startsWith('--only=')) args.only = arg.slice('--only='.length)
    else if (arg.startsWith('--prompt=')) args.prompt = arg.slice('--prompt='.length)
    else if (arg.startsWith('--edit-prompt=')) args.editPrompt = arg.slice('--edit-prompt='.length)
    else if (arg.startsWith('--out=')) args.outDir = arg.slice('--out='.length)
    else if (arg.startsWith('--timeout=')) {
      const parsed = Number(arg.slice('--timeout='.length))
      if (!Number.isFinite(parsed) || parsed < 1000) throw new Error('--timeout must be a number of milliseconds >= 1000')
      args.timeoutMs = parsed
    } else {
      throw new Error('unknown argument: ' + arg)
    }
  }
  if (!['both', 'text', 'edit'].includes(args.only)) throw new Error('--only must be one of: both, text, edit')
  if (args.prompt.trim() === '') throw new Error('--prompt must not be empty')
  if (args.editPrompt.trim() === '') throw new Error('--edit-prompt must not be empty')
  return args
}

function printHelp() {
  console.log([
    'Usage: node _e2e.mjs [options]',
    '',
    'Runs two paid Token Plan image calls unless --dry-run is given.',
    '',
    '  --dry-run              validate key and payloads, make no network calls',
    '  --only=text|edit|both  restrict the real run (default: both)',
    '  --prompt=...           override the text-to-image prompt',
    '  --edit-prompt=...      override the reference-edit prompt',
    '  --out=tmp-e2e          download directory (default: tmp-e2e)',
    '  --timeout=60000        per-request timeout in milliseconds',
    '  --verbose              per-request progress on stderr',
    '  --help                 show this help',
    '',
    'The API key is read from ' + CREDENTIAL_ENV + ' (environment) or from the refs',
    'block of ' + CREDENTIAL_FILE + '. It is never printed - only a masked summary.',
    'The final JSON summary is written to stdout.',
  ].join('\n'))
}

// ---------------------------------------------------------------------------
// Credentials (never printed in full)
// ---------------------------------------------------------------------------
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function maskSecret(value) {
  const text = String(value)
  if (text.length <= 8) return 'len=' + text.length
  return text.slice(0, 4) + '...' + text.slice(-4) + ' len=' + text.length
}

function indentOf(line) {
  const match = /^([ ]*)/.exec(line)
  return match === null ? 0 : match[1].length
}

function unquote(value) {
  // A YAML flow mapping (refs: { KEY: value, OTHER: value }) leaves the trailing
  // separator attached to the scalar; keeping it turns a valid key into an
  // "Invalid API-key" 401, so the comma is stripped before any quote handling.
  let text = value.trim()
  while (text.endsWith(',') || text.endsWith(';')) text = text.slice(0, -1).trimEnd()
  if (text.length >= 2) {
    const first = text.charAt(0)
    const last = text.charAt(text.length - 1)
    if ((first === '"' || first === String.fromCharCode(39)) && last === first) return text.slice(1, -1)
  }
  return text
}

function isLikelyKey(value) {
  return typeof value === 'string' && value.startsWith('sk-') && value.length >= 20
}

function parseRefsBlock(lines) {
  const refs = new Map()
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (/^refs\s*:\s*$/.test(lines[index])) {
      start = index
      break
    }
  }
  if (start === -1) return refs
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (indentOf(line) === 0) break
    const match = /^\s+([A-Za-z0-9_.\-]+)\s*:\s*(.*)$/.exec(line)
    if (match !== null) refs.set(match[1], unquote(match[2]))
  }
  return refs
}

function parseRecords(lines) {
  const records = []
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (/^records\s*:\s*$/.test(lines[index])) {
      start = index
      break
    }
  }
  if (start === -1) return records
  let current = null
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (indentOf(line) === 0) break
    const recordMatch = /^(\s*)-\s+([A-Za-z0-9_.\-]+)\s*:\s*(.*)$/.exec(line)
    if (recordMatch !== null) {
      if (current !== null) records.push(current)
      current = { indent: recordMatch[1].length + 2, top: {}, payload: {} }
      current.top[recordMatch[2]] = unquote(recordMatch[3])
      continue
    }
    if (current === null) continue
    const match = /^\s+([A-Za-z0-9_.\-]+)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    if (indentOf(line) > current.indent) current.payload[match[1]] = unquote(match[2])
    else current.top[match[1]] = unquote(match[2])
  }
  if (current !== null) records.push(current)
  return records
}

function resolveKey() {
  const fromEnv = process.env[CREDENTIAL_ENV]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return { value: fromEnv.trim(), source: 'environment variable ' + CREDENTIAL_ENV }
  }
  if (!existsSync(CREDENTIAL_FILE)) {
    throw new Error('no API key: ' + CREDENTIAL_FILE + ' does not exist and ' + CREDENTIAL_ENV + ' is not set')
  }
  const text = readFileSync(CREDENTIAL_FILE, 'utf8')
  const lines = text.split(/\r?\n/)
  const refs = parseRefsBlock(lines)
  const refValue = refs.get(CREDENTIAL_ENV)
  if (isLikelyKey(refValue)) {
    return { value: refValue, source: 'refs.' + CREDENTIAL_ENV + ' in ' + CREDENTIAL_FILE }
  }
  // The refs value may be a pointer id instead of a literal key; follow it into
  // the records list before giving up.
  const records = parseRecords(lines)
  const wantedId = typeof refValue === 'string' ? refValue.trim() : ''
  for (const record of records) {
    const id = record.top.id !== undefined ? record.top.id : record.payload.id
    const secret = record.payload.secret !== undefined ? record.payload.secret : record.payload.value
    if (typeof secret !== 'string' || secret.trim() === '') continue
    const name = record.top.name !== undefined ? record.top.name : record.payload.name
    if (wantedId !== '' && id === wantedId) {
      return { value: secret.trim(), source: 'records entry ' + wantedId + ' in ' + CREDENTIAL_FILE }
    }
    if (name === CREDENTIAL_ENV) {
      return { value: secret.trim(), source: 'records entry named ' + CREDENTIAL_ENV + ' in ' + CREDENTIAL_FILE }
    }
  }
  throw new Error('no API key: ' + CREDENTIAL_ENV + ' was not found in ' + CREDENTIAL_FILE)
}

// ---------------------------------------------------------------------------
// Provider request/response
// ---------------------------------------------------------------------------
function describeProviderFailure(text, status) {
  const trimmed = text.trim()
  if (trimmed === '') return 'HTTP ' + status
  try {
    const parsed = JSON.parse(trimmed)
    const message = parsed.message !== undefined ? parsed.message : parsed.error && parsed.error.message !== undefined ? parsed.error.message : parsed.code
    const requestId = parsed.request_id !== undefined ? parsed.request_id : parsed.error ? parsed.error.request_id : undefined
    const suffix = typeof requestId === 'string' && requestId.trim() !== '' ? ' (request_id ' + requestId.trim() + ')' : ''
    if (typeof message === 'string' && message.trim() !== '') return 'HTTP ' + status + ': ' + message.trim() + suffix
  } catch {
    // not JSON: fall through to bounded raw text
  }
  return 'HTTP ' + status + ': ' + trimmed.slice(0, 400)
}

function hintForStatus(status) {
  if (status === 401 || status === 403) return ' - the API key is missing, expired, or not authorized for this model'
  if (status === 429) return ' - the plan rate limit was reached; retry later'
  if (status === 400) return ' - the model, size, or prompt was rejected'
  if (status >= 500) return ' - provider-side failure; retry later'
  return ''
}

function imageReferencesOf(body) {
  const choices = body && body.output ? body.output.choices : undefined
  if (!Array.isArray(choices)) return []
  const images = []
  for (const choice of choices) {
    const content = choice && choice.message ? choice.message.content : undefined
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part && typeof part.image === 'string' && part.image.trim() !== '') images.push(part.image.trim())
    }
  }
  return images
}

function requestIdOf(body) {
  const value = body ? body.request_id : undefined
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

async function postGeneration(apiKey, body, timeoutMs, log) {
  const startedAt = Date.now()
  log('POST ' + ENDPOINT + ' model=' + body.model + ' size=' + body.parameters.size)
  let response
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const name = error && error.name
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new Error('the request did not finish within ' + timeoutMs + 'ms; it may still have been billed, so resume from the console instead of retrying blindly')
    }
    throw new Error('the request failed before a response: ' + messageOf(error))
  }
  const text = await response.text()
  const elapsedMs = Date.now() - startedAt
  if (!response.ok) {
    throw new Error('the provider refused the request: ' + describeProviderFailure(text, response.status) + hintForStatus(response.status))
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('the provider response was not JSON: ' + text.trim().slice(0, 300))
  }
  const images = imageReferencesOf(parsed)
  if (images.length === 0) {
    throw new Error('the response carried no image: output.choices[].message.content[].image was missing (request_id ' + requestIdOf(parsed) + ')')
  }
  log('HTTP ' + response.status + ' in ' + elapsedMs + 'ms, request_id ' + requestIdOf(parsed) + ', images=' + images.length)
  return { images, requestId: requestIdOf(parsed), usage: parsed.usage || null, elapsedMs }
}

async function downloadImage(reference, timeoutMs) {
  if (reference.startsWith('data:')) {
    const comma = reference.indexOf(',')
    if (comma === -1) throw new Error('the returned data URL carried no payload')
    const header = reference.slice(5, comma)
    const isBase64 = header.split(';').map((part) => part.trim().toLowerCase()).includes('base64')
    if (!isBase64) throw new Error('the returned data URL was not base64-encoded')
    const data = Buffer.from(reference.slice(comma + 1), 'base64')
    if (data.length === 0) throw new Error('the returned data URL decoded to 0 bytes')
    return data
  }
  if (!/^https?:\/\//i.test(reference)) {
    throw new Error('the returned image reference is neither a data URL nor an http(s) URL: ' + reference.slice(0, 120))
  }
  let response
  try {
    response = await fetch(reference, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    const name = error && error.name
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error('downloading the generated image did not finish within ' + timeoutMs + 'ms')
    throw new Error('downloading the generated image failed before a response: ' + messageOf(error))
  }
  if (!response.ok) throw new Error('downloading the generated image failed with HTTP ' + response.status)
  const stated = Number(response.headers.get('content-length'))
  if (Number.isFinite(stated) && stated > MAX_IMAGE_BYTES) {
    throw new Error('the generated image is ' + stated + ' bytes, over the ' + MAX_IMAGE_BYTES + '-byte cap')
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length === 0) throw new Error('the downloaded image was 0 bytes')
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('the downloaded image is ' + buffer.length + ' bytes, over the ' + MAX_IMAGE_BYTES + '-byte cap')
  return buffer
}

// ---------------------------------------------------------------------------
// Image sniffing / dimensions
// ---------------------------------------------------------------------------
function mediaTypeOf(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.length >= 6 && buffer.toString('latin1', 0, 4) === 'GIF8') return 'image/gif'
  if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return undefined
}

function extensionOf(mediaType) {
  if (mediaType === 'image/jpeg') return '.jpg'
  if (mediaType === 'image/webp') return '.webp'
  if (mediaType === 'image/gif') return '.gif'
  return '.png'
}

function pngDimensions(buffer) {
  if (buffer.length < 24) return undefined
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function jpegDimensions(buffer) {
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
    }
    const length = buffer.readUInt16BE(offset + 2)
    offset += 2 + length
  }
  return undefined
}

function webpDimensions(buffer) {
  if (buffer.length < 30) return undefined
  const chunk = buffer.toString('latin1', 12, 16)
  if (chunk === 'VP8X') {
    return { width: 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)), height: 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) }
  }
  if (chunk === 'VP8 ') {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
  }
  return undefined
}

function dimensionsOf(buffer, mediaType) {
  try {
    if (mediaType === 'image/png') return pngDimensions(buffer)
    if (mediaType === 'image/jpeg') return jpegDimensions(buffer)
    if (mediaType === 'image/gif' && buffer.length >= 10) return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
    if (mediaType === 'image/webp') return webpDimensions(buffer)
  } catch {
    return undefined
  }
  return undefined
}

async function saveImage(buffer, directory, prefix) {
  const mediaType = mediaTypeOf(buffer)
  if (mediaType === undefined) throw new Error('the downloaded bytes are not a PNG/JPEG/WebP/GIF image')
  const extension = extensionOf(mediaType)
  await mkdir(directory, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').slice(0, 15)
  const stem = prefix + '-' + stamp
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const path = join(directory, attempt === 1 ? stem + extension : stem + '-' + attempt + extension)
    try {
      await writeFile(path, buffer, { flag: 'wx' })
      return { path, mediaType, bytes: buffer.length }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
    }
  }
  throw new Error('could not find a free file name under ' + directory)
}

// ---------------------------------------------------------------------------
// In-memory reference PNG (512x288) for the edit call
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, payload) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(payload.length, 0)
  const typeBytes = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, payload])), 0)
  return Buffer.concat([length, typeBytes, payload, crc])
}

function makeReferencePng(width, height) {
  const bands = 8
  const raw = Buffer.alloc(height * (1 + width * 3))
  let offset = 0
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0
    offset += 1
    const band = Math.min(bands - 1, Math.floor((y * bands) / height))
    const shade = band / (bands - 1)
    const red = Math.round(40 + 190 * shade)
    const green = Math.round(70 + 120 * (1 - shade))
    const blue = Math.round(190 - 110 * shade)
    const edgeRow = y < 3 || y >= height - 3
    for (let x = 0; x < width; x += 1) {
      const edge = edgeRow || x < 3 || x >= width - 3
      raw[offset] = edge ? 16 : red
      raw[offset + 1] = edge ? 20 : green
      raw[offset + 2] = edge ? 28 : blue
      offset += 3
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------
async function runTextStep(context) {
  const { args, apiKey, log, summary, outDir } = context
  const body = {
    model: DEFAULT_MODEL,
    input: { messages: [{ role: 'user', content: [{ text: args.prompt }] }] },
    parameters: { size: DEFAULT_SIZE },
  }
  const step = {
    name: 'text-to-image',
    model: DEFAULT_MODEL,
    size: DEFAULT_SIZE,
    prompt: args.prompt,
    status: 'running',
  }
  if (args.dryRun) {
    step.status = 'dry-run'
    step.requestBytes = Buffer.byteLength(JSON.stringify(body))
    step.contentParts = body.input.messages[0].content.length
    step.requestBodyPreview = body
    summary.steps.push(step)
    log('dry-run: text-to-image payload built (' + step.requestBytes + ' bytes, ' + step.contentParts + ' content part)')
    return
  }
  step.startedAt = new Date().toISOString()
  const startedAt = Date.now()
  const result = await postGeneration(apiKey, body, args.timeoutMs, log)
  step.requestId = result.requestId
  const buffer = await downloadImage(result.images[0], args.timeoutMs)
  if (buffer.length === 0) throw new Error('the generated image was empty (0 bytes)')
  const saved = await saveImage(buffer, outDir, 'e2e-text')
  step.file = saved.path
  step.imageBytes = saved.bytes
  step.mediaType = saved.mediaType
  step.dimensions = dimensionsOf(buffer, saved.mediaType) || null
  step.expectedDimensions = { width: 1280, height: 720 }
  step.sizeMatchesRequest = step.dimensions !== null && step.dimensions.width === 1280 && step.dimensions.height === 720
  step.usage = result.usage
  step.elapsedMs = Date.now() - startedAt
  step.status = 'passed'
  summary.steps.push(step)
  log('text-to-image OK: ' + step.imageBytes + ' bytes, dimensions ' + JSON.stringify(step.dimensions) + ', saved ' + step.file)
}

async function runEditStep(context) {
  const { args, apiKey, log, summary, outDir } = context
  const png = makeReferencePng(REFERENCE_WIDTH, REFERENCE_HEIGHT)
  const referenceMediaType = mediaTypeOf(png)
  if (referenceMediaType !== 'image/png') throw new Error('the in-memory reference image is not a valid PNG (encoder bug)')
  const referenceDimensions = pngDimensions(png)
  const dataUrl = 'data:image/png;base64,' + png.toString('base64')
  const step = {
    name: 'reference-edit',
    model: DEFAULT_MODEL,
    size: DEFAULT_SIZE,
    prompt: args.editPrompt,
    referenceBytes: png.length,
    referenceDimensions: referenceDimensions || null,
    referenceDataUrlChars: dataUrl.length,
    status: 'running',
  }
  if (dataUrl.length > MAX_INPUT_DATA_URL_CHARS) {
    throw new Error('the reference data URL is ' + dataUrl.length + ' characters, over the ' + MAX_INPUT_DATA_URL_CHARS + '-character provider cap; shrink the reference image')
  }
  const content = [{ image: dataUrl }, { text: args.editPrompt }]
  const body = {
    model: DEFAULT_MODEL,
    input: { messages: [{ role: 'user', content }] },
    parameters: { size: DEFAULT_SIZE },
  }
  if (args.dryRun) {
    const previewBody = {
      model: DEFAULT_MODEL,
      input: { messages: [{ role: 'user', content: [{ image: '<data-url>' }, { text: args.editPrompt }] }] },
      parameters: { size: DEFAULT_SIZE },
    }
    step.status = 'dry-run'
    step.contentOrder = content.map((part) => (part.image === undefined ? 'text' : 'image'))
    step.requestBytesWithoutImage = Buffer.byteLength(JSON.stringify(previewBody))
    summary.steps.push(step)
    log('dry-run: reference-edit payload built (reference ' + png.length + ' bytes, data URL ' + dataUrl.length + ' chars)')
    return
  }
  step.startedAt = new Date().toISOString()
  const startedAt = Date.now()
  const result = await postGeneration(apiKey, body, args.timeoutMs, log)
  step.requestId = result.requestId
  const buffer = await downloadImage(result.images[0], args.timeoutMs)
  if (buffer.length === 0) throw new Error('the edited image was empty (0 bytes)')
  const saved = await saveImage(buffer, outDir, 'e2e-edit')
  step.file = saved.path
  step.imageBytes = saved.bytes
  step.mediaType = saved.mediaType
  step.dimensions = dimensionsOf(buffer, saved.mediaType) || null
  step.usage = result.usage
  step.elapsedMs = Date.now() - startedAt
  step.status = 'passed'
  summary.steps.push(step)
  log('reference-edit OK: ' + step.imageBytes + ' bytes, dimensions ' + JSON.stringify(step.dimensions) + ', saved ' + step.file)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const startedAt = Date.now()
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('argument error: ' + messageOf(error))
    console.error('run with --help for usage')
    return 1
  }
  if (args.help) {
    printHelp()
    return 0
  }
  const log = args.verbose ? (line) => process.stderr.write('[e2e] ' + line + '\n') : () => {}
  const summary = {
    status: 'running',
    dryRun: args.dryRun,
    endpoint: ENDPOINT,
    model: DEFAULT_MODEL,
    size: DEFAULT_SIZE,
    startedAt: new Date(startedAt).toISOString(),
    steps: [],
  }

  let key
  try {
    key = resolveKey()
  } catch (error) {
    summary.status = 'failed'
    summary.error = messageOf(error)
    summary.hint = 'set ' + CREDENTIAL_ENV + '=sk-sp-... before running, or add ' + CREDENTIAL_ENV + ' to the refs block of ' + CREDENTIAL_FILE
    summary.elapsedMs = Date.now() - startedAt
    console.log(JSON.stringify(summary, null, 2))
    console.error('e2e failed: ' + summary.error)
    return 1
  }
  summary.key = { source: key.source, masked: maskSecret(key.value), length: key.value.length }
  log('key ' + summary.key.masked + ' from ' + key.source)
  if (!key.value.startsWith('sk-')) log('warning: the resolved key does not start with sk-; the provider will likely refuse it')

  const outDir = isAbsolute(args.outDir) ? args.outDir : resolve(REPO_ROOT, args.outDir)
  summary.outputDirectory = outDir
  const context = { args, apiKey: key.value, log, summary, outDir }

  const selected = []
  if (args.only === 'both' || args.only === 'text') selected.push(['text-to-image', runTextStep])
  if (args.only === 'both' || args.only === 'edit') selected.push(['reference-edit', runEditStep])

  let failures = 0
  for (const pair of selected) {
    const name = pair[0]
    const run = pair[1]
    try {
      log('step ' + name + ' starting')
      await run(context)
    } catch (error) {
      failures += 1
      const message = messageOf(error)
      const existing = summary.steps.find((entry) => entry.name === name)
      if (existing !== undefined) {
        existing.status = 'failed'
        existing.error = message
      } else {
        summary.steps.push({ name, status: 'failed', error: message })
      }
      console.error('step ' + name + ' failed: ' + message)
      if (message.includes('HTTP 401') || message.includes('HTTP 403')) break
    }
  }

  summary.failures = failures
  summary.status = failures === 0 ? (args.dryRun ? 'dry-run-ok' : 'passed') : 'failed'
  summary.images = summary.steps
    .filter((entry) => typeof entry.file === 'string')
    .map((entry) => ({ file: entry.file, bytes: entry.imageBytes, dimensions: entry.dimensions || null }))
  summary.elapsedMs = Date.now() - startedAt
  summary.finishedAt = new Date().toISOString()
  console.log(JSON.stringify(summary, null, 2))
  return failures === 0 ? 0 : 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error('unexpected e2e failure: ' + messageOf(error))
    process.exitCode = 1
  })
