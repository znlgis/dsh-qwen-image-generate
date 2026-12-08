/**
 * Qwen Token Plan image and video generation for DeepSeek Harness.
 *
 * Registers three model-facing tools: `qwen_image_generate` calls the
 * multimodal-generation endpoint, downloads the generated PNG files into the
 * session workspace, and returns them both as local paths and (when the active
 * model route accepts images) as chat image blocks; `qwen_video_generate`
 * submits an asynchronous video-synthesis task, polls it, and downloads the
 * finished MP4 into the session workspace; `qwen_image_list` reads back the
 * manifest of what was already produced.
 *
 * The implementation is split by responsibility, so a change lands in one file:
 * - `src/config.js`      defaults, limits and the resolved configuration
 * - `src/errors.js`      the two failure shapes a tool may surface
 * - `src/http.js`        authenticated calls, bounded reads, downloads
 * - `src/media.js`       container sniffing, dimensions, file-name formatting
 * - `src/workspace.js`   session directory, containment, names, manifest
 * - `src/ledger.js`      the pending-task ledger for billed renders
 * - `src/retry.js`       retry policy for paid steps
 * - `src/image-args.js` / `src/video-args.js`  argument validation
 * - `src/tools/*.js`     one file per registered tool
 *
 * The plugin imports no Harness package at runtime: profile-installed bundles
 * resolve Harness packages through the loader, and staying dependency-free keeps
 * activation robust.
 *
 * @module dsh-qwen-image
 */

import { resolveConfig } from './src/config.js'
import { registerImageTool } from './src/tools/image.js'
import { registerListTool } from './src/tools/list.js'
import { registerVideoTool } from './src/tools/video.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-qwen-image'

/** Services this plugin uses; only the tool registry is mandatory. */
export const inject = ['tools']

/**
 * Register the plugin's tools. Every tool closes over the same resolved
 * configuration, so one patch row configures all of them.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  registerImageTool(ctx, config)
  registerListTool(ctx, config)
  registerVideoTool(ctx, config)
}
