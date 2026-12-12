/**
 * Defaults, limits and the resolved plugin configuration.
 *
 * Every value here is part of the contract: `cordis.patch.yml` overrides them by
 * name, so renaming one is a breaking change even though nothing imports it.
 *
 * @module dsh-qwen-image/config
 */



export const DEFAULT_API_KEY_ENV = 'DASHSCOPE_API_KEY'

export const DEFAULT_BASE_URL = 'https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation'

export const DEFAULT_MODEL = 'wan2.7-image-pro'

export const DEFAULT_VIDEO_MODEL = 'wan3.0-video'

export const DEFAULT_VIDEO_BASE_URL = 'https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/video-generation/video-synthesis'

export const DEFAULT_VIDEO_RESOLUTION = '720P'

export const DEFAULT_VIDEO_RATIO = '16:9'

export const DEFAULT_VIDEO_DURATION = 5

export const DEFAULT_VIDEO_TIMEOUT_MS = 180_000

export const DEFAULT_VIDEO_POLL_INTERVAL_MS = 5_000

/**
 * Default poll window. The tool declares a deadline that covers the longest
 * window it accepts, so a long render is not severed mid-poll with the task id
 * lost; this default just keeps the usual answer prompt, returning the task id
 * to resume instead of blocking the turn until the render finishes.
 */
export const DEFAULT_VIDEO_WAIT_MS = 90_000

export const DEFAULT_SIZE = '1024*1024'

/**
 * Raw-byte ceiling for one reference image read through `image_paths`. Reading is
 * cheap; the real ceiling is the encoded payload the service accepts, which is
 * enforced separately by `maxInputDataUrlChars`.
 */
export const DEFAULT_MAX_INPUT_BYTES = 8 * 1024 * 1024

/**
 * Ceiling for one reference data URL, in characters of the full `data:` string.
 * Measured against the Token Plan endpoint: payloads around 86k characters are
 * accepted, payloads at 110k and above come back as "Invalid or unsupported
 * reference image data" or as a failed download of the data URL. The default
 * keeps a margin under the observed cliff so a doomed request is refused here
 * instead of after a billed round trip.
 */
export const DEFAULT_MAX_INPUT_DATA_URL_CHARS = 100_000

/**
 * Smallest reference image side the endpoint accepts. Observed on
 * wan2.7-image-pro: a 1x1 PNG comes back as a 400 "resolution must be at least
 * 240x240". A reference below this cannot succeed, so it is refused locally and
 * the billed round trip is saved.
 */
export const MIN_REFERENCE_SIDE = 240

/**
 * Documented output sizes, ordered so a caller that only knows the reference
 * image gets a same-shape answer instead of the square default.
 */
export const SIZE_PRESETS = [
  '1024*1024',
  '1536*1024',
  '1024*1536',
  '1280*720',
  '720*1280',
  '1152*864',
  '864*1152',
  '1536*864',
  '864*1536',
  '2048*1024',
  '1024*2048',
]

/**
 * Whole-call budget for one image request batch. A synchronous request has no
 * task id to resume, so the budget is what keeps a paid result from being lost:
 * the plugin reports its own timeout while the host deadline, declared from
 * {@link imageToolTimeoutMs}, stays above every window the tool accepts. A slice
 * of the budget is reserved for downloading images already generated and billed.
 */
export const DEFAULT_TIMEOUT_MS = 110_000

/**
 * Share of one image call's budget kept back for downloading generated files.
 * Result URLs expire and the images are already billed, so the fetch phase must
 * not lose the race against the generation budget.
 */
export const DOWNLOAD_RESERVE_MS = 15_000

/** Floor for the image download phase, even when generation spent the budget. */
export const DOWNLOAD_FLOOR_MS = 5_000

/** Ceiling for the image download phase, so one call stays near the budget. */
export const DOWNLOAD_CEILING_MS = 30_000

/** Per-request budget for fetching a finished video; the task id survives a failure. */
export const VIDEO_DOWNLOAD_BUDGET_MS = 60_000

/** Attempts (including the first) for one retryable video download. */
export const MAX_VIDEO_DOWNLOAD_ATTEMPTS = 3

/** Download caps: one runaway response must not exhaust memory. */
export const DEFAULT_MAX_IMAGE_BYTES = 64 * 1024 * 1024

export const DEFAULT_MAX_VIDEO_BYTES = 512 * 1024 * 1024

/** Submission budget: creating a task is quick, so its failure mode stays a clean timeout. */
export const VIDEO_SUBMIT_BUDGET_MS = 60_000

/**
 * Largest per-call image budget a caller may ask for through `timeout_ms`. The
 * declared tool deadline is derived from it, so the two must move together:
 * a smaller deadline would let the host cut a call this tool still accepts.
 */
export const MAX_IMAGE_TIMEOUT_MS = 600_000

/** Longest `wait_seconds` the video tool accepts. */
export const MAX_VIDEO_WAIT_SECONDS = 1_800

/** Headroom on the declared deadline for process, filesystem and attachment work. */
export const DEADLINE_SLACK_MS = 60_000

/** Declared deadline for `qwen_image_list`: one local manifest read. */
export const LIST_TIMEOUT_MS = 30_000

/** Hard cap on images one call may produce, whatever the parameter shape. */
export const MAX_IMAGES_PER_CALL = 6

/**
 * Prompt length the Service documents as truncatable. Past this the caller gets a
 * warning instead of a silent cut.
 */
export const MAX_PROMPT_CHARS = 4_000

/** Provider words that point at the reference image instead of the prompt itself. */
export const INPUT_IMAGE_PATTERN = /(?:image|img|data ?url|base64|reference|input)/iu

export const INPUT_TOO_LARGE_PATTERN = /(?:too large|exceed|over\s+(?:the\s+)?(?:size|limit|max)|payload too large|maximum size)/iu

/** Attempts (including the first) for one retryable image request or download. */
export const MAX_IMAGE_ATTEMPTS = 3

/** First retry delay; doubles per attempt and honours a Retry-After hint. */
export const IMAGE_RETRY_DELAY_MS = 800

/** How many prompt requests one batch call may keep in flight. */
export const IMAGE_BATCH_CONCURRENCY = 3

/** JSONL ledger of generated files, appended in the output directory. */
export const MANIFEST_FILE = '.manifest.jsonl'

/** Models documented for the Token Plan image endpoint. */
export const KNOWN_MODELS = [
  'qwen-image-3.0-pro',
  'qwen-image-2.0-pro',
  'qwen-image-2.0',
  'wan2.7-image',
  'wan2.7-image-pro',
]

/** Models documented for the Token Plan video endpoint (Wan 3.0 and HappyHorse). */
export const KNOWN_VIDEO_MODELS = [
  'wan3.0-video',
  'wan3.0-video-prime',
  'happyhorse-1.1-t2v',
  'happyhorse-1.1-i2v',
  'happyhorse-1.1-r2v',
]

/** Resolution tiers shared by the documented video models. */
export const VIDEO_RESOLUTIONS = ['480P', '720P', '1080P']

/** Aspect ratios across the documented video models; `adaptive` lets Wan choose. */
export const VIDEO_RATIOS = ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16', '4:5', '5:4', '9:21']

/** Media slot types understood by `wan3.0-video` input.media. */
export const VIDEO_MEDIA_TYPES = [
  'first_frame',
  'last_frame',
  'reference_image',
  'reference_video',
  'reference_audio',
  'file',
  'link',
]

/** Path fragment that identifies the asynchronous video-synthesis endpoint. */
export const VIDEO_SUBMIT_SUFFIX = '/services/aigc/video-generation/video-synthesis'

/** Ledger of submitted-but-unfinished tasks, kept beside the downloaded videos. */
export const PENDING_TASKS_FILE = '.pending-tasks.json'

/** Consecutive retryable poll failures tolerated before the wait gives up. */
export const MAX_QUERY_FAILURES = 5

/** Consecutive status-less poll answers tolerated before a task is called dead. */
export const MAX_UNKNOWN_POLLS = 6

/** Cap on one retry wait, whatever the service hints. */
export const MAX_RETRY_DELAY_MS = 30_000

/**
 * The host deadline `qwen_image_generate` declares, in milliseconds.
 *
 * DSH arms a cooperative deadline per tool call only when the definition declares
 * `timeoutMs`; a definition without one is never cut off. The value therefore
 * covers the largest window the tool itself allows — an explicit `timeout_ms`, or
 * the configured budget — plus the download phase, so a call doing paid work is
 * never severed by the host before the plugin can report its own result.
 *
 * @param config - the resolved plugin configuration.
 * @returns the deadline to declare on the tool definition.
 */
export function imageToolTimeoutMs(config) {
  return Math.max(config.timeoutMs, MAX_IMAGE_TIMEOUT_MS) + DOWNLOAD_CEILING_MS + DEADLINE_SLACK_MS
}

/**
 * The host deadline `qwen_video_generate` declares, in milliseconds: submission,
 * the longest wait the tool accepts, one poll interval of scheduling slack on
 * each side, the download retries and their back-off. Much longer than the image
 * deadline because one call can wait out a whole render, which is why it is
 * derived from the accepted maximum rather than from the configured default.
 *
 * @param config - the resolved plugin configuration.
 * @returns the deadline to declare on the tool definition.
 */
export function videoToolTimeoutMs(config) {
  const submit = Math.min(config.videoTimeoutMs, VIDEO_SUBMIT_BUDGET_MS)
  const wait = Math.max(config.videoWaitMs, MAX_VIDEO_WAIT_SECONDS * 1_000)
  const download = MAX_VIDEO_DOWNLOAD_ATTEMPTS * Math.min(config.videoTimeoutMs, VIDEO_DOWNLOAD_BUDGET_MS)
    + (MAX_VIDEO_DOWNLOAD_ATTEMPTS - 1) * MAX_RETRY_DELAY_MS
  return submit + wait + config.videoPollIntervalMs * 2 + download + DEADLINE_SLACK_MS
}

/** Resolved plugin configuration after defaults. */
export function resolveConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback)
  const text = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)
  return {
    apiKeyEnv: text(config.apiKeyEnv, DEFAULT_API_KEY_ENV),
    baseUrl: text(config.baseUrl, DEFAULT_BASE_URL),
    defaultModel: text(config.defaultModel, DEFAULT_MODEL),
    defaultSize: text(config.defaultSize, DEFAULT_SIZE),
    videoBaseUrl: text(config.videoBaseUrl, DEFAULT_VIDEO_BASE_URL),
    defaultVideoModel: text(config.defaultVideoModel, DEFAULT_VIDEO_MODEL),
    defaultVideoResolution: text(config.defaultVideoResolution, DEFAULT_VIDEO_RESOLUTION),
    defaultVideoRatio: text(config.defaultVideoRatio, DEFAULT_VIDEO_RATIO),
    defaultVideoDuration: positive(config.defaultVideoDuration, DEFAULT_VIDEO_DURATION),
    videoTimeoutMs: positive(config.videoTimeoutMs, DEFAULT_VIDEO_TIMEOUT_MS),
    videoPollIntervalMs: positive(config.videoPollIntervalMs, DEFAULT_VIDEO_POLL_INTERVAL_MS),
    videoWaitMs: positive(config.videoWaitMs, DEFAULT_VIDEO_WAIT_MS),
    outputDir: text(config.outputDir, ''),
    timeoutMs: positive(config.timeoutMs, DEFAULT_TIMEOUT_MS),
    maxImageBytes: positive(config.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES),
    maxVideoBytes: positive(config.maxVideoBytes, DEFAULT_MAX_VIDEO_BYTES),
    maxInputBytes: positive(config.maxInputBytes, DEFAULT_MAX_INPUT_BYTES),
    maxInputDataUrlChars: positive(config.maxInputDataUrlChars, DEFAULT_MAX_INPUT_DATA_URL_CHARS),
    asciiStems: config.asciiStems === true,
    allowedSizes: Array.isArray(config.allowedSizes)
      ? config.allowedSizes.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
      : [],
  }
}
