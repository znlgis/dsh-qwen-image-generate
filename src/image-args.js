/**
 * Validation and normalization of `qwen_image_generate` arguments, including the
 * local reference-image checks that refuse a doomed request before it is billed.
 *
 * @module dsh-qwen-image/image-args
 */

import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { KNOWN_MODELS, MAX_IMAGES_PER_CALL, MAX_IMAGE_TIMEOUT_MS, MIN_REFERENCE_SIDE } from './config.js'
import { ImageArgsError, QwenImageError, tooSmallError } from './errors.js'
import { dataUrlDimensions, dataUrlOf, imageDimensionsOf, sanitizeFileStem, sniffMediaType } from './media.js'
import { isNonBlankString } from './util.js'
import { resolvesInside } from './workspace.js'

/** Validate and normalize the model-supplied arguments. */
export function parseArgs(args, config) {
  if (args === null || typeof args !== 'object') throw new ImageArgsError('arguments must be an object')
  if (args.output_dir !== undefined && typeof args.output_dir !== 'string') {
    throw new ImageArgsError('output_dir must be a string')
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  const rawPrompts = args.prompts
  let prompts
  if (rawPrompts !== undefined) {
    if (!Array.isArray(rawPrompts) || rawPrompts.length === 0 || rawPrompts.length > MAX_IMAGES_PER_CALL) {
      throw new ImageArgsError('prompts must be an array of 1 to ' + MAX_IMAGES_PER_CALL + ' non-empty strings')
    }
    prompts = rawPrompts.map((entry, index) => {
      if (!isNonBlankString(entry)) throw new ImageArgsError('prompts[' + index + '] must be a non-empty string')
      return entry.trim()
    })
    if (prompt !== '') throw new ImageArgsError('pass either prompt (one string) or prompts (a list of them), not both')
  } else if (prompt === '') {
    throw new ImageArgsError('prompt must be a non-empty string (pass prompts to draw several different images in one call)')
  }

  const model = isNonBlankString(args.model) ? args.model.trim() : config.defaultModel
  if (!KNOWN_MODELS.includes(model)) {
    throw new ImageArgsError('model "' + model + '" is not a Token Plan image model; use one of ' + KNOWN_MODELS.join(', '))
  }
  const size = isNonBlankString(args.size) ? args.size.trim() : config.defaultSize
  if (!/^[0-9]{2,5}[*][0-9]{2,5}$/u.test(size)) {
    throw new ImageArgsError('size "' + size + '" must look like 1024*1024 (width*height)')
  }
  // An explicitly configured allow-list catches a shape the account cannot use
  // before the request is sent; an empty list keeps every size the service may
  // accept, which is what a new install wants.
  if (config.allowedSizes.length > 0 && !config.allowedSizes.includes(size)) {
    throw new ImageArgsError('size "' + size + '" is not one of the sizes this plugin allows: ' + config.allowedSizes.join(', '))
  }
  const count = args.count === undefined ? 1 : args.count
  if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES_PER_CALL) {
    throw new ImageArgsError('count must be an integer from 1 to ' + MAX_IMAGES_PER_CALL)
  }
  const promptCount = prompts === undefined ? 1 : prompts.length
  const total = promptCount * count
  if (total > MAX_IMAGES_PER_CALL) {
    throw new ImageArgsError('one call may produce at most ' + MAX_IMAGES_PER_CALL + ' images: ' + promptCount + ' prompt(s) x ' + count + ' asks for ' + total)
  }
  const sourceNames = args.name_prefix
  let namePrefixes
  if (sourceNames !== undefined) {
    const list = Array.isArray(sourceNames) ? sourceNames : [sourceNames]
    if (list.some((entry) => !isNonBlankString(entry))) {
      throw new ImageArgsError('name_prefix must be a non-empty string or an array of them')
    }
    if (Array.isArray(sourceNames) && sourceNames.length !== total) {
      throw new ImageArgsError('name_prefix as an array needs one name per image (' + total + '), got ' + sourceNames.length)
    }
    namePrefixes = list.map((entry) => {
      const stem = sanitizeFileStem(entry.trim(), config.asciiStems)
      if (stem === undefined) throw new ImageArgsError('name_prefix "' + entry + '" has no usable file-name characters')
      return stem
    })
  }
  const seed = args.seed
  if (seed !== undefined && (!Number.isInteger(seed) || seed < 0 || seed > 2_147_483_647)) {
    throw new ImageArgsError('seed must be an integer from 0 to 2147483647')
  }
  const negativePrompt = args.negative_prompt
  if (negativePrompt !== undefined && typeof negativePrompt !== 'string') {
    throw new ImageArgsError('negative_prompt must be a string')
  }
  const trimmedNegative = typeof negativePrompt === 'string' ? negativePrompt.trim() : ''
  const images = args.image_urls
  if (images !== undefined) {
    if (!Array.isArray(images) || images.length > 3 || images.some((entry) => !isNonBlankString(entry))) {
      throw new ImageArgsError('image_urls must be an array of 1 to 3 non-empty image URLs or data URLs')
    }
  }
  const imagePaths = args.image_paths
  if (imagePaths !== undefined) {
    if (!Array.isArray(imagePaths) || imagePaths.length === 0 || imagePaths.length > 3
      || imagePaths.some((entry) => !isNonBlankString(entry))) {
      throw new ImageArgsError('image_paths must be an array of 1 to 3 non-empty paths inside the session workspace')
    }
    if (images !== undefined) throw new ImageArgsError('pass either image_urls or image_paths, not both')
  }
  const rawTimeout = args.timeout_ms
  let timeoutMs
  if (rawTimeout !== undefined) {
    if (!Number.isInteger(rawTimeout) || rawTimeout < 5_000 || rawTimeout > MAX_IMAGE_TIMEOUT_MS) {
      throw new ImageArgsError('timeout_ms must be an integer from 5000 to ' + MAX_IMAGE_TIMEOUT_MS + ' milliseconds')
    }
    timeoutMs = rawTimeout
  }
  const region = args.edit_region
  let editRegion
  if (region !== undefined) {
    if (region === null || typeof region !== 'object') {
      throw new ImageArgsError('edit_region must be an object with x, y, width, height in 0..1 fractions of the reference image')
    }
    const fields = ['x', 'y', 'width', 'height']
    const numbers = {}
    for (const field of fields) {
      const value = region[field]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new ImageArgsError('edit_region.' + field + ' must be a number from 0 to 1')
      }
      numbers[field] = value
    }
    if (numbers.width === 0 || numbers.height === 0) {
      throw new ImageArgsError('edit_region.width and edit_region.height must be greater than 0')
    }
    if (numbers.x + numbers.width > 1.0000001 || numbers.y + numbers.height > 1.0000001) {
      throw new ImageArgsError('edit_region must stay inside the reference image: x + width and y + height must not exceed 1')
    }
    if (imagePaths === undefined && images === undefined) {
      throw new ImageArgsError('edit_region needs image_paths or image_urls: there is no reference image to edit')
    }
    editRegion = numbers
  }
  return {
    prompt,
    prompts,
    namePrefixes,
    namePrefixIsList: Array.isArray(sourceNames),
    model,
    size,
    count,
    seed,
    negativePrompt: trimmedNegative === '' ? undefined : trimmedNegative.slice(0, 500),
    negativePromptWasTrimmed: trimmedNegative.length > 500,
    watermark: typeof args.watermark === 'boolean' ? args.watermark : undefined,
    promptExtend: typeof args.prompt_extend === 'boolean' ? args.prompt_extend : undefined,
    images: images?.map((entry) => entry.trim()),
    imagePaths: imagePaths?.map((entry) => entry.trim()),
    timeoutMs,
    editRegion,
  }
}

/**
 * Turn the two reference-image arguments into data URLs the service can read.
 * `image_urls` is passed through untouched (public URLs are downloaded by the
 * service), except that an inline data URL is size-checked here because it rides
 * in this request body. `image_paths` is the
 * convenience that avoids making the caller base64 a local file by hand: the
 * path is resolved inside the session workspace, read, sniffed, and encoded,
 * then the encoded length is checked against the payload ceiling the service
 * itself enforces — refusing here costs nothing, a rejection after the fact
 * costs a billed round trip.
 */
export async function resolveReferenceImages(options, session, config) {
  const urls = options.images ?? []
  const paths = options.imagePaths ?? []
  if (urls.length > 0 && paths.length > 0) {
    throw new ImageArgsError('pass either image_urls or image_paths, not both')
  }
  if (paths.length === 0) {
    // A public URL is fetched by the service, so its length is the server's
    // business; an inline data URL travels in this very request body and hits the
    // same payload ceiling `image_paths` does, so it is refused here instead of
    // after a billed round trip that comes back as an opaque "invalid reference
    // image" 400.
    for (const entry of urls) {
      if (!entry.startsWith('data:')) continue
      // The payload cap is checked before the shape: a body the service cannot
      // even receive is the more fundamental problem, and "too large" is the more
      // actionable message for the caller.
      if (entry.length > config.maxInputDataUrlChars) {
        throw new QwenImageError(
          'image_urls entry is ' + entry.length + ' data URL characters, over the '
            + config.maxInputDataUrlChars + '-character cap; the service rejects payloads this large'
            + ' (resize or re-encode the image and pass image_paths, or host it at a public URL)',
          'QWEN_IMAGE_INPUT_TOO_LARGE',
        )
      }
      const dimensions = dataUrlDimensions(entry)
      if (dimensions !== undefined && (dimensions.width < MIN_REFERENCE_SIDE || dimensions.height < MIN_REFERENCE_SIDE)) {
        throw tooSmallError('(image_urls data URL)', dimensions)
      }
    }
    return { images: urls.length === 0 ? undefined : urls, sizes: [], derived: false }
  }
  const resolved = []
  for (const entry of paths) {
    const target = isAbsolute(entry) ? entry : resolvePath(session, entry)
    if (!await resolvesInside(session, target)) {
      throw new ImageArgsError('image_paths entries must stay inside the session workspace (' + session + '); got "' + entry + '"')
    }
    let buffer
    try {
      buffer = await readFile(target)
    } catch (error) {
      if (error?.code === 'ENOENT') throw new ImageArgsError('image_paths entry not found: "' + entry + '"')
      throw new ImageArgsError('image_paths entry could not be read: "' + entry + '": ' + (error?.message ?? String(error)))
    }
    if (buffer.byteLength === 0) throw new ImageArgsError('image_paths entry is empty: "' + entry + '"')
    if (buffer.byteLength > config.maxInputBytes) {
      throw new QwenImageError(
        'reference image "' + entry + '" is ' + buffer.byteLength + ' bytes, over the ' + config.maxInputBytes
          + '-byte cap; shrink it before passing image_paths or raise maxInputBytes',
        'QWEN_IMAGE_INPUT_TOO_LARGE',
      )
    }
    const mediaType = sniffMediaType(new Uint8Array(buffer))
    if (mediaType === undefined) {
      throw new ImageArgsError('image_paths entry is not a PNG/JPEG/WebP/GIF image: "' + entry + '"')
    }
    const dataUrl = dataUrlOf(buffer, mediaType)
    if (dataUrl.length > config.maxInputDataUrlChars) {
      throw new QwenImageError(
        'reference image "' + entry + '" encodes to ' + dataUrl.length + ' data URL characters, over the '
          + config.maxInputDataUrlChars + '-character cap; the service rejects payloads this large'
          + ' (resize the image, re-encode it smaller, or host it at a public URL and pass image_urls)',
        'QWEN_IMAGE_INPUT_TOO_LARGE',
      )
    }
    const dimensions = imageDimensionsOf(new Uint8Array(buffer))
    if (dimensions !== undefined && (dimensions.width < MIN_REFERENCE_SIDE || dimensions.height < MIN_REFERENCE_SIDE)) {
      throw tooSmallError('"' + entry + '"', dimensions)
    }
    resolved.push({ dataUrl, dimensions })
  }
  return { images: resolved.map((item) => item.dataUrl), sizes: resolved.map((item) => item.dimensions), derived: true }
}

/**
 * Whether a 400 means the model rejected the batch count field. A prompt that
 * the provider merely refuses must never be retried once per image: retrying
 * costs one paid request per image for an answer that cannot change, so the
 * fallback only triggers when the failure names the count field itself.
 */
export function isBatchCountRejected(error) {
  if (error?.status !== 400) return false
  const message = String(error?.message ?? '').toLowerCase()
  // The count field is reported as `n`, "batch", or "count"; a generic
  // "InvalidParameter" (a rejected size or seed, say) must not match, or a
  // request that can never succeed would be billed once per image.
  const namesCount = /(^|[^a-z])(?:n|batch|count)([^a-z]|$)/u.test(message)
    || /number\s+of\s+images?|image\s+count|batch\s+size/u.test(message)
  if (!namesCount) return false
  return /not\s+support|unsupport|invalid|unknown|unexpected|illegal|exceed|maximum|must\s+be|out\s+of\s+range|too\s+large/u.test(message)
}
