/**
 * Small, dependency-free helpers shared by every other module.
 *
 * @module dsh-qwen-image/util
 */



/** Whether a value is a non-blank string. */
export function isNonBlankString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** A bounded, single-line rendering of one remote source for a message. */
export function shortSource(source) {
  const text = String(source ?? '')
  return text.length <= 120 ? text : text.slice(0, 117) + '...'
}

/** The file-name part of a path, whatever the platform separator. */
export function baseNameOf(path) {
  const separator = String.fromCharCode(92)
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf(separator))
  return cut === -1 ? path : path.slice(cut + 1)
}

/** Timestamp fragment shared by one batch so its files sort together. */
export function stamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Combine the caller's cancellation with the request budget. */
export function combineSignals(caller, timeout) {
  if (caller === undefined) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([caller, timeout])
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (caller.aborted || timeout.aborted) {
    controller.abort()
    return controller.signal
  }
  caller.addEventListener('abort', abort, { once: true })
  timeout.addEventListener('abort', abort, { once: true })
  return controller.signal
}

/** Combine the caller's cancellation with one request budget. */
export function requestSignal(exec, budgetMs) {
  return combineSignals(exec.signal, AbortSignal.timeout(budgetMs))
}

/** Sleep for a poll interval while honouring cancellation. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Whether an error means "the caller stopped waiting", not "the request failed". */
export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.name === 'TimeoutError'
}

/** Map with a concurrency cap, preserving order and collecting each outcome. */
export async function mapSettled(items, limit, run) {
  const outcomes = new Array(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      try {
        outcomes[index] = { status: 'fulfilled', value: await run(items[index], index) }
      } catch (error) {
        outcomes[index] = { status: 'rejected', reason: error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return outcomes
}
