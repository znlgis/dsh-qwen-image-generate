/**
 * The two failure shapes the tools surface: a stable-coded `QwenImageError` the
 * model can act on, and `ImageArgsError` for a call it must re-shape.
 *
 * @module dsh-qwen-image/errors
 */

import { MIN_REFERENCE_SIDE } from './config.js'

/** A failure the model can act on, carrying a stable code for the tool result. */
export class QwenImageError extends Error {
  constructor(message, code, status) {
    super(message)
    this.name = 'QwenImageError'
    this.code = code
    /** HTTP status when the failure came from a response; drives retry choices. */
    this.status = status
  }
}

/** A harness tool argument failure: the model must change the arguments. */
export class ImageArgsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ImageArgsError'
    this.code = 'INVALID_ARGS'
  }
}

/** One actionable failure for a download that exceeds its configured cap. */
export function oversizeError(what, bytes, limit, configKey, code) {
  return new QwenImageError(
    what + ' is ' + bytes + ' bytes, over the ' + limit + '-byte cap; raise ' + configKey + ' to accept it',
    code,
  )
}

/** The error for a reference image that is valid but too small to be accepted. */
export function tooSmallError(label, dimensions) {
  return new QwenImageError(
    'reference image ' + label + ' is ' + dimensions.width + 'x' + dimensions.height + 'px; the service needs at least '
      + MIN_REFERENCE_SIDE + 'x' + MIN_REFERENCE_SIDE + 'px in both directions, so enlarge or re-export it before editing',
    'QWEN_IMAGE_BAD_INPUT',
  )
}

/** A locally raised cancellation, shaped like the platform's AbortError. */
export function abortError(message = 'the tool call was cancelled') {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}
