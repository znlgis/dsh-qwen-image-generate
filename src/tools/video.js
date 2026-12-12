/**
 * Registers `qwen_video_generate`: submits an asynchronous render, polls it
 * inside the call budget, and downloads the finished file while keeping the task
 * id recoverable.
 *
 * @module dsh-qwen-image/tools/video
 */

import { mkdir } from 'node:fs/promises'
import { KNOWN_VIDEO_MODELS, MAX_QUERY_FAILURES, MAX_UNKNOWN_POLLS, MAX_VIDEO_WAIT_SECONDS, VIDEO_DOWNLOAD_BUDGET_MS, VIDEO_MEDIA_TYPES, VIDEO_RATIOS, VIDEO_RESOLUTIONS, VIDEO_SUBMIT_BUDGET_MS, videoToolTimeoutMs } from '../config.js'
import { QwenImageError } from '../errors.js'
import { downloadVideo, queryVideoTask, resolveApiKey, submitVideoTask } from '../http.js'
import { forgetPendingTask, readPendingTasks, rememberPendingTask } from '../ledger.js'
import { isAbortError, isNonBlankString, requestSignal, sleep, stamp } from '../util.js'
import { extensionOf } from '../media.js'
import { QUERY_RETRY, VIDEO_DOWNLOAD_RETRY, isTransient, retryDelay, withRetry } from '../retry.js'
import { parseVideoArgs, pendingVideoResult, videoSourceOf, videoTaskFailure, videoTaskStatus, videoTaskUrl } from '../video-args.js'
import { appendManifest, outputDirectory, writeUniqueFile } from '../workspace.js'

/** Register this tool against the host registry. */
export function registerVideoTool(ctx, config) {
  ctx.tools.register({
    name: 'qwen_video_generate',
    description: 'Generate a short video from a text prompt (and optionally first-frame, last-frame, or reference media) '
      + 'with the Qwen Token Plan video models (wan3.0-video by default). Submission is asynchronous: this call polls for '
      + 'up to wait_seconds (default ' + Math.floor(config.videoWaitMs / 1000) + 's; the tool declares a host deadline that '
      + 'covers the whole accepted range) and returns status "pending" with a task_id when the render is still running — call it again with '
      + 'that task_id to keep waiting and download the finished MP4. A pending result has no video field, only taskId and '
      + 'message; submitted ids are also listed in .pending-tasks.json in the output directory. Rendering usually takes '
      + 'between one and several minutes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: 'What should happen in the video, as a full shot description. Required unless media or task_id is given.',
        },
        model: {
          type: 'string',
          enum: KNOWN_VIDEO_MODELS,
          description: 'Video model id. wan3.0-video handles text, first/last frame, and all-reference input; '
            + 'happyhorse-1.1-t2v/i2v/r2v are text, first-frame, and reference specializations. Defaults to "' + config.defaultVideoModel + '".',
        },
        resolution: {
          type: 'string',
          enum: VIDEO_RESOLUTIONS,
          description: 'Resolution tier. Defaults to "' + config.defaultVideoResolution + '".',
        },
        ratio: {
          type: 'string',
          enum: VIDEO_RATIOS,
          description: 'Aspect ratio; "adaptive" lets wan3.0-video follow the input media. Defaults to "' + config.defaultVideoRatio + '".',
        },
        duration: {
          type: 'integer',
          description: 'Length in seconds: -1 (model decides) or 2 through 30. Defaults to ' + config.defaultVideoDuration + '.',
        },
        audio: {
          type: 'boolean',
          description: 'Whether the output carries an audio track, for models that support sound. Defaults to the service setting.',
        },
        watermark: {
          type: 'boolean',
          description: 'Add the model watermark. Defaults to the service setting.',
        },
        seed: {
          type: 'integer',
          description: 'Random seed: -1 or 0 through 2147483647.',
        },
        prompt_extend: {
          type: 'boolean',
          description: 'Let the service rewrite the prompt before rendering. Defaults to the service setting.',
        },
        media: {
          type: 'array',
          description: 'Input media slots. first_frame/last_frame cannot be mixed with reference_* or file/link; '
            + 'reference_image/reference_video/reference_audio combine freely. Order defines "image 1"/"video 1" in the prompt.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'url'],
            properties: {
              type: { type: 'string', enum: VIDEO_MEDIA_TYPES },
              url: { type: 'string', description: 'Public HTTP(S) URL, oss:// temporary URL, or data:{MIME};base64,... payload.' },
            },
          },
        },
        task_id: {
          type: 'string',
          description: 'Continue waiting for an already submitted task instead of submitting a new one.',
        },
        wait_seconds: {
          type: 'integer',
          description: 'How long this call keeps polling before returning a pending task id, 1 to ' + MAX_VIDEO_WAIT_SECONDS
            + '. Defaults to ' + Math.floor(config.videoWaitMs / 1000) + ' seconds; the declared host deadline covers the whole range.',
        },
        output_dir: {
          type: 'string',
          description: 'Directory for the saved file; relative paths resolve against the session directory. Defaults to qwen-videos under it.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['model', 'taskId', 'status'],
        properties: {
          model: { type: 'string', description: 'Model that produced (or is producing) the video.' },
          taskId: { type: 'string', description: 'Task id; pass it back to keep polling a pending task.' },
          status: { type: 'string', enum: ['succeeded', 'pending'], description: 'Whether the MP4 is downloaded or still rendering.' },
          video: {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
              path: { type: 'string', description: 'Saved MP4 path in the workspace.' },
              bytes: { type: 'integer', description: 'Saved byte size.' },
              mediaType: { type: 'string', description: 'Saved video media type.' },
              durationSeconds: { type: 'integer', description: 'Video length reported by the service, in seconds.' },
              ratio: { type: 'string', description: 'Aspect ratio reported by the service.' },
            },
          },
          message: { type: 'string', description: 'Why the call returned without a file, when it did.' },
          warnings: {
            type: 'array',
            items: { type: 'string' },
            description: 'Non-fatal notes: arguments ignored while resuming a task, or a finished render whose download still needs the task id.',
          },
        },
      },
      render: (_args, value) => {
        const blocks = []
        if (value.status === 'pending') {
          blocks.push({
            type: 'text',
            text: '<videoTask model="' + value.model + '" taskId="' + value.taskId + '" status="pending">\n'
              + (value.message ?? 'The video is still rendering.') + '\n'
              + 'Call qwen_video_generate again with task_id "' + value.taskId + '" to keep waiting and download the finished MP4.\n'
              + '</videoTask>',
          })
        } else {
          const video = value.video
          const details = [
            video.bytes === undefined ? '' : video.bytes + ' bytes',
            video.mediaType ?? '',
            video.durationSeconds === undefined ? '' : video.durationSeconds + 's',
            video.ratio ?? '',
          ].filter((entry) => entry !== '').join(', ')
          blocks.push({
            type: 'text',
            text: '<generatedVideo model="' + value.model + '" taskId="' + value.taskId + '">\n'
              + '1. ' + video.path + (details === '' ? '' : ' (' + details + ')') + '\n'
              + '</generatedVideo>',
          })
        }
        if (Array.isArray(value.warnings) && value.warnings.length > 0) {
          blocks.push({
            type: 'text',
            text: '<warnings>' + String.fromCharCode(10) + value.warnings.map((warning) => '- ' + warning).join(String.fromCharCode(10)) + String.fromCharCode(10) + '</warnings>',
          })
        }
        return blocks
      },
      presentationMeta: (_args, value) => (value.video === undefined
        ? { taskId: value.taskId }
        : { paths: [value.video.path] }),
    },
    isConcurrencySafe: () => true,
    // One call can wait out a whole render, so the declared deadline spans the
    // longest wait this tool accepts plus submission and download: the plugin
    // always reports before the host could cut the call short.
    timeoutMs: videoToolTimeoutMs(config),
    async execute(args, exec) {
      const options = parseVideoArgs(args, config)
      const apiKey = await resolveApiKey(ctx, config.apiKeyEnv)
      const directory = await outputDirectory(ctx, config.outputDir, args.output_dir, exec, 'qwen-videos')
      // Validate the endpoint before submitting: a malformed videoBaseUrl must
      // fail before a billed task exists, not after it.
      videoTaskUrl(config.videoBaseUrl, 'probe')

      const warnings = []
      // The declared deadline covers the whole accepted range, so a long wait is
      // honoured; the cost is a turn that blocks for it.
      if (options.waitSeconds * 1000 > config.videoWaitMs) {
        warnings.push('wait_seconds (' + options.waitSeconds + 's) is longer than the configured default (' + Math.floor(config.videoWaitMs / 1000) + 's), so this turn blocks until the render finishes or the wait ends; a smaller wait_seconds answers sooner and resumes with the task_id.')
      }
      const ledger = await readPendingTasks(directory)
      const recorded = options.taskId === undefined ? undefined : ledger[options.taskId]
      if (recorded !== undefined && isNonBlankString(recorded.model) && KNOWN_VIDEO_MODELS.includes(recorded.model)) {
        // The ledger knows what was submitted: resuming by task id must not
        // restate the model, and the result must not misreport it either.
        if (isNonBlankString(args.model) && args.model.trim() !== recorded.model) {
          warnings.push('model "' + args.model.trim() + '" was ignored on resume: task ' + options.taskId + ' was submitted with ' + recorded.model + '.')
        }
        options.model = recorded.model
      }
      if (options.taskId !== undefined && (options.prompt !== '' || options.media !== undefined)) {
        warnings.push('task_id was given, so prompt/media were ignored; the already submitted task is polled as-is.')
      }

      let taskId = options.taskId
      let submission = recorded
      if (taskId === undefined) {
        const input = {}
        if (options.prompt !== '') input.prompt = options.prompt
        if (options.media !== undefined) input.media = options.media
        const parameters = {
          resolution: options.resolution,
          duration: options.duration,
        }
        // Wan 3.0 owns adaptive ratios and audio tracks; HappyHorse derives the
        // ratio from its first frame and rejects these parameters. A first/last
        // frame request keeps the frame's own shape unless a ratio was asked for.
        const followsFrame = options.media !== undefined
          && options.media.some((entry) => entry.type === 'first_frame' || entry.type === 'last_frame')
        if (options.ratioGiven || options.model.startsWith('wan3.0')) {
          parameters.ratio = followsFrame && !options.ratioGiven ? 'adaptive' : options.ratio
        }
        if (options.audio !== undefined && options.model.startsWith('wan3.0')) parameters.audio = options.audio
        if (options.seed !== undefined) parameters.seed = options.seed
        if (options.watermark !== undefined) parameters.watermark = options.watermark
        // The service requires prompt rewriting when a document or web page is
        // attached, so a file/link slot forces it on unless already requested.
        const needsExtend = options.media !== undefined
          && options.media.some((entry) => entry.type === 'file' || entry.type === 'link')
        if (options.promptExtend !== undefined) parameters.prompt_extend = options.promptExtend
        else if (needsExtend) parameters.prompt_extend = true

        try {
          taskId = await submitVideoTask({
            baseUrl: config.videoBaseUrl,
            apiKey,
            model: options.model,
            input,
            parameters,
            // A create call is quick: a budget under the host's kill window keeps
            // its failure mode a clean timeout instead of a killed process.
            signal: requestSignal(exec, Math.min(config.videoTimeoutMs, VIDEO_SUBMIT_BUDGET_MS)),
          })
        } catch (error) {
          if (isAbortError(error) && !exec.signal?.aborted) {
            throw new QwenImageError(
              'the video submission timed out before a task id came back, so a task may exist and be billing; check the Token Plan console before resubmitting, because a resubmission is charged again',
              'QWEN_VIDEO_SUBMIT_UNKNOWN',
            )
          }
          throw error
        }
        submission = {
          model: options.model,
          prompt: options.prompt === '' ? undefined : options.prompt,
          parameters,
          submittedAt: new Date().toISOString(),
        }
      }

      const taskUrl = videoTaskUrl(config.videoBaseUrl, taskId)
      const deadline = Date.now() + options.waitSeconds * 1000
      await mkdir(directory, { recursive: true })
      // The task is billed the moment it is submitted, so its id is recorded
      // before the first poll: a killed process or a cancelled wait can resume
      // the render instead of paying for a second one.
      if (options.taskId === undefined || recorded === undefined) {
        await rememberPendingTask(directory, taskId, {
          model: options.model,
          directory,
          submittedAt: submission?.submittedAt ?? new Date().toISOString(),
          prompt: options.prompt === '' ? undefined : options.prompt,
          parameters: submission?.parameters,
        })
      }
      const result = (value) => (warnings.length === 0 ? value : { ...value, warnings })
      const pending = (taskStatus, note) => result(pendingVideoResult(taskId, options, taskStatus, note))

      let body
      let status
      let unknownStreak = 0
      let failureStreak = 0
      for (;;) {
        // One query must never outlive the caller's own wait budget, or a hung
        // request would overshoot wait_seconds by the whole request budget.
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          return pending(status)
        }
        try {
          body = await queryVideoTask(
            taskUrl,
            apiKey,
            requestSignal(exec, Math.min(config.videoTimeoutMs, Math.max(1_000, remaining))),
          )
          failureStreak = 0
        } catch (error) {
          if (isAbortError(error)) {
            return pending(status, 'the wait was cancelled while the task was still rendering; the task id stays valid for 24 hours')
          }
          if (!isTransient(error, QUERY_RETRY) || failureStreak >= MAX_QUERY_FAILURES) throw error
          failureStreak += 1
          try {
            await sleep(retryDelay(error, config.videoPollIntervalMs * 2), exec.signal)
          } catch (sleepError) {
            if (isAbortError(sleepError)) {
              return pending(status, 'the wait was cancelled while the task was still rendering')
            }
            throw sleepError
          }
          continue
        }
        status = videoTaskStatus(body)
        if (status === 'SUCCEEDED') break
        if (status === 'FAILED' || status === 'CANCELED') {
          await forgetPendingTask(directory, taskId)
          throw new QwenImageError(
            'video task ' + taskId + ' ended as ' + status + ': ' + videoTaskFailure(body),
            'QWEN_VIDEO_TASK_FAILED',
          )
        }
        if (status === 'UNKNOWN') {
          // A status-less answer is usually one malformed poll, not a dead render.
          // A long run of them means polling cannot make progress, but the task
          // may still be rendering and billing: keep its id in the ledger and let
          // the caller decide instead of dropping the only proof of the charge.
          unknownStreak += 1
          if (unknownStreak > MAX_UNKNOWN_POLLS) {
            return pending(status, 'the service kept answering without a task status; the task id stays valid for 24 hours, so retry with task_id "' + taskId + '" before resubmitting')
          }
        } else {
          unknownStreak = 0
        }
        if (Date.now() + config.videoPollIntervalMs > deadline) {
          return pending(status)
        }
        try {
          await sleep(config.videoPollIntervalMs, exec.signal)
        } catch (error) {
          if (isAbortError(error)) {
            return pending(status, 'the wait was cancelled while the task was still rendering')
          }
          throw error
        }
      }

      const source = videoSourceOf(body)
      if (source === undefined) {
        await forgetPendingTask(directory, taskId)
        throw new QwenImageError('the finished video task carried no video URL', 'QWEN_VIDEO_NO_VIDEO')
      }
      let downloaded
      try {
        downloaded = await withRetry(
          () => downloadVideo(source, requestSignal(exec, Math.min(config.videoTimeoutMs, VIDEO_DOWNLOAD_BUDGET_MS)), config.maxVideoBytes),
          exec.signal,
          VIDEO_DOWNLOAD_RETRY,
        )
      } catch (error) {
        if (isAbortError(error)) {
          // The render finished and was billed; the ledger keeps its id so a
          // later call can fetch the file without paying for a second render.
          return result(pendingVideoResult(
            taskId,
            options,
            'SUCCEEDED',
            'the video finished rendering but the download was interrupted; call qwen_video_generate again with task_id "' + taskId + '" to fetch it (no new render, no new charge)',
          ))
        }
        throw error
      }
      const { data, mediaType } = downloaded
      const file = await writeUniqueFile(directory, 'video_' + stamp() + '_1', extensionOf(mediaType), data)
      await forgetPendingTask(directory, taskId)
      const video = { path: file, bytes: data.byteLength, mediaType }
      const usage = body?.usage ?? {}
      const durationSeconds = usage.video_duration ?? usage.duration
      if (Number.isInteger(durationSeconds)) video.durationSeconds = durationSeconds
      const ratio = usage.video_ratio ?? usage.ratio
      if (isNonBlankString(ratio)) video.ratio = ratio
      const parameters = submission?.parameters ?? {}
      const record = {
        createdAt: new Date().toISOString(),
        kind: 'video',
        file,
        taskId,
        model: options.model,
        prompt: submission?.prompt,
        resolution: parameters.resolution,
        duration: parameters.duration,
        ratio: parameters.ratio,
        seed: parameters.seed,
        audio: parameters.audio,
        watermark: parameters.watermark,
        promptExtend: parameters.prompt_extend,
        requestId: body?.request_id,
        bytes: video.bytes,
        mediaType: video.mediaType,
        durationSeconds: video.durationSeconds,
        renderedRatio: video.ratio,
      }
      try {
        await appendManifest(directory, [record])
      } catch (error) {
        warnings.push('the generation manifest could not be written: ' + (error?.message ?? String(error)))
      }
      return result({ model: options.model, taskId, status: 'succeeded', video })
    },
    presentCall(args) {
      const input = args !== null && typeof args === 'object' ? args : {}
      return {
        card: 'generic',
        title: 'Generate video (' + (typeof input.model === 'string' ? input.model : config.defaultVideoModel) + ')',
        kind: 'other',
        rawInput: {
          prompt: typeof input.prompt === 'string' ? input.prompt : undefined,
          duration: typeof input.duration === 'number' ? input.duration : config.defaultVideoDuration,
          resolution: typeof input.resolution === 'string' ? input.resolution : config.defaultVideoResolution,
        },
      }
    },
  })
}
