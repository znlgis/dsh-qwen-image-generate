/**
 * The HTTP surface: authenticated calls, bounded body reads, downloads, and the
 * mapping from provider status codes to actionable errors.
 *
 * @module dsh-qwen-image/http
 */

import { INPUT_IMAGE_PATTERN, INPUT_TOO_LARGE_PATTERN, KNOWN_MODELS } from './config.js'
import { QwenImageError, oversizeError } from './errors.js'
import { sniffMediaType, sniffVideoType } from './media.js'
import { isAbortError, isNonBlankString } from './util.js'

/** Read a provider failure body as one actionable sentence, request id included. */
export function providerMessage(text, status) {
  const trimmed = text.trim()
  if (trimmed === '') return `HTTP ${status}`
  try {
    const parsed = JSON.parse(trimmed)
    const message = parsed?.message ?? parsed?.error?.message ?? parsed?.code
    const requestId = parsed?.request_id ?? parsed?.error?.request_id
    const suffix = isNonBlankString(requestId) ? ` (request_id ${String(requestId).trim()})` : ''
    if (isNonBlankString(message)) return `HTTP ${status}: ${message.trim()}${suffix}`
    return `HTTP ${status}: ${trimmed.slice(0, 400)}${suffix}`
  } catch {
    // Not JSON: keep the bounded raw text.
  }
  return `HTTP ${status}: ${trimmed.slice(0, 400)}`
}

/**
 * Classify a 400 from the generation endpoint. The service collapses several
 * unrelated causes into one status, so the provider sentence is the only signal:
 * a reference image the service cannot read is a different fix (shrink or host
 * it) from a prompt or size it will never accept (change the request).
 */
export function classifyBadRequest(detail, error, status) {
  if (status !== 400) return error
  const message = String(detail ?? '')
  if (INPUT_IMAGE_PATTERN.test(message)) {
    if (INPUT_TOO_LARGE_PATTERN.test(message)) return new QwenImageError(error.message, 'QWEN_IMAGE_INPUT_TOO_LARGE', 400)
    return new QwenImageError(error.message, 'QWEN_IMAGE_BAD_INPUT', 400)
  }
  return error
}

/**
 * Read the plan API key. The credential store wins, then the launch environment;
 * the reference name is what configuration holds, never the value itself.
 */
export async function resolveApiKey(ctx, apiKeyEnv) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(apiKeyEnv)
      if (hit !== undefined && isNonBlankString(hit.value)) return hit.value
    } catch {
      // A refused reference is not fatal: the environment layer may still hold it.
    }
  }
  const fromEnv = process.env[apiKeyEnv]
  if (isNonBlankString(fromEnv)) return fromEnv.trim()
  throw new QwenImageError(
    `no Qwen Token Plan API key: store it as the credential "${apiKeyEnv}" `
      + `(Settings > Models and credentials, or the credentials file) or export ${apiKeyEnv} before launching DSH`,
    'QWEN_IMAGE_NO_API_KEY',
  )
}

/** Call the generation endpoint and return the parsed body. */
export async function requestGeneration(options) {
  const { baseUrl, apiKey, model, prompt, size, count, negativePrompt, seed, watermark, promptExtend, images, editRegion, signal } = options
  const content = []
  for (const image of images ?? []) content.push({ image })
  // The endpoint has no region parameter, so a region-limited edit is expressed in
  // the prompt: the model is the only consumer of the coordinates.
  const region = editRegion === undefined
    ? ''
    : String.fromCharCode(10) + 'Only change the rectangular region x=' + editRegion.x.toFixed(3)
      + ', y=' + editRegion.y.toFixed(3) + ', width=' + editRegion.width.toFixed(3)
      + ', height=' + editRegion.height.toFixed(3)
      + ' (fractions of the image, origin at the top-left). Leave everything outside that region exactly as it is.'
  content.push({ text: prompt + region })
  const parameters = {}
  if (size !== undefined) parameters.size = size
  // Only state a multi-image count: the field's name and support differ across
  // model families, and one image is every model's default anyway.
  if (count !== undefined && count > 1) parameters.n = count
  // Negative prompts are a qwen-image-3.0-series parameter; other models reject
  // unknown parameters instead of ignoring them.
  if (negativePrompt !== undefined && model.startsWith('qwen-image-3.')) parameters.negative_prompt = negativePrompt
  if (seed !== undefined) parameters.seed = seed
  if (watermark !== undefined) parameters.watermark = watermark
  if (promptExtend !== undefined) parameters.prompt_extend = promptExtend

  let response
  try {
    response = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        input: { messages: [{ role: 'user', content }] },
        parameters,
      }),
      signal,
    })
  } catch (error) {
    // A timeout leaves it unknown whether the request was billed, so it is
    // surfaced as a cancellation instead of being retried and billed twice.
    if (isAbortError(error)) throw error
    throw new QwenImageError(`the image request failed before a response: ${error?.message ?? String(error)}`, 'QWEN_IMAGE_NETWORK')
  }

  const text = await response.text()
  if (!response.ok) {
    const detail = providerMessage(text, response.status)
    if (response.status === 401 || response.status === 403) {
      throw new QwenImageError(
        'the image request was refused: ' + detail
          + ' — the API key is missing or expired, or this account is not entitled to the model; '
          + 'generation works with one of: ' + KNOWN_MODELS.join(', ')
          + ' (a 403 for one model alone means the plan does not include it)',
        'QWEN_IMAGE_FORBIDDEN',
        response.status,
      )
    }
    if (response.status === 429) {
      throw new QwenImageError('the image request was refused: ' + detail + ' — the plan rate limit was reached; retry later', 'QWEN_IMAGE_REQUEST_FAILED', 429)
    }
    // Classify on the provider's own sentence: the wrapper below always mentions
    // "image", so matching against it would route every 400 to the input branch.
    throw classifyBadRequest(detail, new QwenImageError(
      'the image request was refused: ' + detail + ' — the model, size, prompt, or a reference image was rejected',
      'QWEN_IMAGE_REQUEST_FAILED',
      response.status,
    ), response.status)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new QwenImageError(`the image response was not JSON: ${text.trim().slice(0, 200)}`, 'QWEN_IMAGE_BAD_RESPONSE')
  }
}

/**
 * Read a response body while never buffering more than `limitBytes`. A stated
 * Content-Length over the cap is refused before the body is read; otherwise the
 * stream is abandoned as soon as the accumulated size crosses the cap, so a
 * mislabeled or endless response cannot exhaust memory.
 */
export async function readBodyLimited(response, limitBytes, what, configKey, code) {
  const stated = Number(response.headers.get('content-length'))
  if (Number.isFinite(stated) && stated > limitBytes) throw oversizeError(what, stated, limitBytes, configKey, code)
  if (response.body === null) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.byteLength > limitBytes) throw oversizeError(what, buffer.byteLength, limitBytes, configKey, code)
    return buffer
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limitBytes) {
        await reader.cancel().catch(() => {})
        throw oversizeError(what, total, limitBytes, configKey, code)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  return data
}

/** Download one produced image into bytes plus its media type. */
export async function downloadImage(url, signal, maxBytes) {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',')
    if (comma === -1) throw new QwenImageError('the returned data URL carried no payload', 'QWEN_IMAGE_BAD_RESPONSE')
    const header = url.slice(5, comma)
    if (!header.split(';').map((part) => part.trim().toLowerCase()).includes('base64')) {
      throw new QwenImageError('the returned data URL is not base64-encoded', 'QWEN_IMAGE_BAD_RESPONSE')
    }
    const data = new Uint8Array(Buffer.from(url.slice(comma + 1), 'base64'))
    if (data.byteLength > maxBytes) {
      throw oversizeError('the returned data URL image', data.byteLength, maxBytes, 'maxImageBytes', 'QWEN_IMAGE_DOWNLOAD_TOO_LARGE')
    }
    // The media type declared by a data URL is a hint; the signature decides.
    const mediaType = sniffMediaType(data)
    if (mediaType === undefined) {
      throw new QwenImageError('the returned data URL is not a PNG/JPEG/WebP/GIF image', 'QWEN_IMAGE_BAD_RESPONSE')
    }
    return { data, mediaType }
  }
  const response = await fetch(url, { signal })
  if (!response.ok) {
    throw new QwenImageError(
      'downloading the generated image failed with HTTP ' + response.status,
      'QWEN_IMAGE_DOWNLOAD_FAILED',
      response.status,
    )
  }
  const buffer = await readBodyLimited(response, maxBytes, 'the generated image', 'maxImageBytes', 'QWEN_IMAGE_DOWNLOAD_TOO_LARGE')
  const header = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  const mediaType = header === 'image/jpeg' || header === 'image/webp' || header === 'image/gif' || header === 'image/png'
    ? header
    : sniffMediaType(buffer)
  if (mediaType === undefined) {
    throw new QwenImageError('the downloaded file is not a PNG/JPEG/WebP/GIF image', 'QWEN_IMAGE_DOWNLOAD_FAILED')
  }
  return { data: buffer, mediaType }
}

/** Download one produced video into bytes plus its media type. */
export async function downloadVideo(url, signal, maxBytes) {
  let response
  try {
    response = await fetch(url, { signal })
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new QwenImageError(
      'downloading the generated video failed before a response: ' + (error?.message ?? String(error)),
      'QWEN_VIDEO_NETWORK',
    )
  }
  if (!response.ok) {
    throw new QwenImageError(
      'downloading the generated video failed with HTTP ' + response.status,
      'QWEN_VIDEO_DOWNLOAD_FAILED',
      response.status,
    )
  }
  const data = await readBodyLimited(response, maxBytes, 'the generated video', 'maxVideoBytes', 'QWEN_VIDEO_DOWNLOAD_TOO_LARGE')
  if (data.byteLength === 0) {
    throw new QwenImageError('the downloaded video was empty', 'QWEN_VIDEO_DOWNLOAD_FAILED')
  }
  const header = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  const mediaType = header.startsWith('video/') ? header : sniffVideoType(data) ?? 'video/mp4'
  return { data, mediaType }
}

/** Submit one asynchronous video task and return its identifier. */
export async function submitVideoTask(options) {
  const { baseUrl, apiKey, model, input, parameters, signal } = options
  let response
  try {
    response = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
        'X-DashScope-Async': 'enable',
      },
      body: JSON.stringify({ model, input, parameters }),
      signal,
    })
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new QwenImageError('the video request failed before a response: ' + (error?.message ?? String(error)), 'QWEN_VIDEO_NETWORK')
  }
  const text = await response.text()
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403
      ? ' — the API key is missing, expired, or not authorized for this model'
      : response.status === 429
        ? ' — the plan rate limit was reached; retry later'
        : response.status === 400
          ? ' — the model, prompt, media, or parameters were rejected'
          : ''
    throw new QwenImageError('the video request was refused: ' + providerMessage(text, response.status) + hint, 'QWEN_VIDEO_REQUEST_FAILED')
  }
  const body = parseJsonBody(text, 'the video submission')
  const taskId = body?.output?.task_id
  if (!isNonBlankString(taskId)) {
    throw new QwenImageError('the service accepted the video request without a task id', 'QWEN_VIDEO_BAD_RESPONSE')
  }
  return String(taskId).trim()
}

/** Query one asynchronous video task and return its parsed body. */
export async function queryVideoTask(url, apiKey, signal) {
  let response
  try {
    response = await fetch(url, { headers: { Authorization: 'Bearer ' + apiKey }, signal })
  } catch (error) {
    // Abort and timeout both mean the poll did not answer in time; treating the
    // timeout as a network failure would retry it and overshoot the wait window.
    if (isAbortError(error)) throw error
    throw new QwenImageError('querying the video task failed before a response: ' + (error?.message ?? String(error)), 'QWEN_VIDEO_NETWORK')
  }
  const text = await response.text()
  if (!response.ok) {
    const error = new QwenImageError(
      'querying the video task was refused: ' + providerMessage(text, response.status),
      'QWEN_VIDEO_QUERY_FAILED',
      response.status,
    )
    const retryAfter = Number(response.headers.get('retry-after'))
    if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000
    throw error
  }
  return parseJsonBody(text, 'the video task')
}

/** Parse one JSON response body or fail with a stable code. */
export function parseJsonBody(text, what) {
  try {
    return JSON.parse(text)
  } catch {
    throw new QwenImageError(what + ' response was not JSON: ' + text.trim().slice(0, 200), 'QWEN_VIDEO_BAD_RESPONSE')
  }
}

/** Extract every generated image reference from one successful response body. */
export function imageEntriesOf(body) {
  const choices = body?.output?.choices
  if (!Array.isArray(choices)) return { images: [], rewriteStatus: undefined }
  const images = []
  for (const choice of choices) {
    const content = choice?.message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part?.image === 'string' && part.image.trim() !== '') images.push(part.image.trim())
    }
  }
  return { images, rewriteStatus: typeof body?.output?.rewrite_status === 'string' ? body.output.rewrite_status : undefined }
}
