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
 * Default poll window. Kept below the host's default 120 s per-call timeout: a
 * window longer than the host allows leaves the task running (and billed) while
 * the process is killed mid-poll and the task id is lost with it.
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
 * Whole-call budget for one image request batch. Kept under the host's default
 * 120 s per-call timeout: a budget the host outlives means the call is killed
 * before this plugin can report anything, and a synchronous image request has
 * no task id to resume, so a paid result is simply lost. A slice of it is
 * reserved for downloading images the generation phase already paid for.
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

/** Submission budget: creating a task is quick and must not outlive the host's kill window. */
export const VIDEO_SUBMIT_BUDGET_MS = 60_000

/** The host's default per-call timeout, used only for an advisory warning. */
export const HOST_DEFAULT_TIMEOUT_MS = 120_000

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
