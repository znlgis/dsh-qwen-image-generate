/**
 * Registers `qwen_image_generate`: batch prompts, reference images, the paid
 * generation call and the download/attachment/manifest tail.
 *
 * @module dsh-qwen-image/tools/image
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DOWNLOAD_CEILING_MS, DOWNLOAD_FLOOR_MS, DOWNLOAD_RESERVE_MS, IMAGE_BATCH_CONCURRENCY, KNOWN_MODELS, MANIFEST_FILE, MAX_IMAGE_TIMEOUT_MS, MAX_PROMPT_CHARS, imageToolTimeoutMs } from '../config.js'
import { QwenImageError, abortError } from '../errors.js'
import { downloadImage, imageEntriesOf, requestGeneration, resolveApiKey } from '../http.js'
import { isBatchCountRejected, parseArgs, resolveReferenceImages } from '../image-args.js'
import { extensionOf, sizeForShape } from '../media.js'
import { IMAGE_RETRY, withRetry } from '../retry.js'
import { baseNameOf, combineSignals, isAbortError, isNonBlankString, mapSettled, shortSource, stamp } from '../util.js'
import { appendManifest, outputDirectory, routeAcceptsImages, sessionDirectory, writeUniqueFile } from '../workspace.js'

/** Register this tool against the host registry. */
export function registerImageTool(ctx, config) {
  ctx.tools.register({
    name: 'qwen_image_generate',
    description: 'Generate images from one prompt, or draw several different subjects in a single call '
      + '(wan2.7-image-pro by default, plus qwen-image-3.0-pro and others), save them to the session workspace, and return their paths. '
      + 'Use prompts (up to 6 entries) for a whole set, or count to redraw one prompt. name_prefix names the files, '
      + 'and every call appends a manifest recording the prompt and parameters. Pass image_urls to edit existing images. '
      + 'Generation takes tens of seconds per image.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: 'What to draw, as a full image description. The service may truncate very long prompts. Pass prompts instead to draw several different images in one call.',
        },
        prompts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several different subjects in one call: 1 to 6 prompts, one image per prompt (count redraws each). One request per prompt; a failed prompt is reported in warnings while the others still return.',
        },
        name_prefix: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
          description: 'Base file name(s) for the saved images. A string prefixes every file (cat gives cat_01.png); an array names each image in order and must match the image count. Defaults to qwen_<timestamp>_<n>.',
        },
        model: {
          type: 'string',
          enum: KNOWN_MODELS,
          description: `Image model id. Defaults to "${config.defaultModel}".`,
        },
        size: {
          type: 'string',
          description: `Output resolution as width*height, such as 1024*1024, 1536*1024, or 720*1280. Defaults to "${config.defaultSize}".`,
        },
        count: {
          type: 'integer',
          description: 'How many images to produce per prompt, 1 through 6. Defaults to 1; prompts x count must stay within 6 images per call.',
        },
        negative_prompt: {
          type: 'string',
          description: 'What must not appear in the image. Only the qwen-image-3.0 series accepts this parameter; other models ignore it and the result reports a warning. At most 500 characters.',
        },
        image_urls: {
          type: 'array',
          items: { type: 'string' },
          description: 'Input images (public URLs or data URLs) to edit instead of generating from text alone; 1 through 3. Prefer image_paths for a local file.',
        },
        image_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Local reference images (1 through 3 paths inside the session workspace, PNG/JPEG/WebP/GIF) to edit instead of generating from text alone. The plugin reads and encodes them, so no manual base64 is needed. Cannot be combined with image_urls.',
        },
        edit_region: {
          type: 'object',
          additionalProperties: false,
          required: ['x', 'y', 'width', 'height'],
          description: 'Limit an edit to one rectangle, given as 0-1 fractions of the reference image (origin top-left). The region is sent to the model as a prompt hint; the model still regenerates the whole frame.',
          properties: {
            x: { type: 'number', description: 'Left edge as a fraction of the reference width, 0 to 1.' },
            y: { type: 'number', description: 'Top edge as a fraction of the reference height, 0 to 1.' },
            width: { type: 'number', description: 'Region width as a fraction of the reference width, greater than 0.' },
            height: { type: 'number', description: 'Region height as a fraction of the reference height, greater than 0.' },
          },
        },
        timeout_ms: {
          type: 'integer',
          description: 'Budget for this one call in milliseconds, 5000 to ' + MAX_IMAGE_TIMEOUT_MS + '; overrides the configured timeoutMs. The tool declares a host deadline that covers this whole range, so a longer budget is honoured rather than severed.',
        },
        seed: {
          type: 'integer',
          description: 'Random seed in [0, 2147483647] for reproducible output.',
        },
        watermark: {
          type: 'boolean',
          description: 'Add the "Qwen-Image" watermark. Defaults to the service setting.',
        },
        prompt_extend: {
          type: 'boolean',
          description: 'Let the service rewrite the prompt before drawing. Defaults to the service setting.',
        },
        output_dir: {
          type: 'string',
          description: 'Directory for the saved files; relative paths resolve against the session directory. Defaults to qwen-images under it.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['model', 'images'],
        properties: {
          model: { type: 'string', description: 'Model that produced the images.' },
          images: {
            type: 'array',
            description: 'One entry per generated image, in request order.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['path'],
              properties: {
                path: { type: 'string', description: 'Saved file path in the workspace.' },
                width: { type: 'integer', description: 'Pixel width reported by the service.' },
                height: { type: 'integer', description: 'Pixel height reported by the service.' },
                bytes: { type: 'integer', description: 'Saved byte size.' },
                mediaType: { type: 'string', description: 'Media type recorded for the image: the saved file\'s type, or the attachment store\'s normalized type when the image is shown in chat.' },
                attachmentId: { type: 'string', description: 'Durable attachment reference when the image is also shown in the chat.' },
                attachmentBytes: { type: 'integer', description: 'Normalized attachment byte size; the chat image block uses this, not the saved file size.' },
                promptIndex: { type: 'integer', description: 'Index of the prompt in prompts that produced this image (0 for a single prompt).' },
              },
            },
          },
          warnings: {
            type: 'array',
            items: { type: 'string' },
            description: 'Non-fatal notes: an ignored parameter, a failed prompt in a multi-prompt call, a rejected batch count, or a skipped download.',
          },
          manifestPath: { type: 'string', description: 'JSONL ledger recording every saved file with its prompt and parameters; appended in the output directory.' },
          rewriteStatus: { type: 'string', description: 'Prompt-rewrite status reported by the service, when present.' },
        },
      },
      render: (_args, value) => {
        const lines = value.images.map((image, index) => `${index + 1}. ${image.path}`
          + `${image.width === undefined || image.height === undefined ? '' : ` (${image.width}x${image.height}px)`}`)
        const blocks = [{
          type: 'text',
          text: `<generatedImages model="${value.model}">\n${lines.join('\n')}\n</generatedImages>`,
        }]
        for (const image of value.images) {
          if (image.attachmentId === undefined) continue
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: image.attachmentId,
              mediaType: image.mediaType ?? 'image/png',
              bytes: image.attachmentBytes ?? image.bytes ?? 0,
              width: image.width ?? 0,
              height: image.height ?? 0,
              name: image.path.split(/[\\/]/u).pop(),
            },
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
      presentationMeta: (_args, value) => ({ paths: value.images.map((image) => image.path) }),
    },
    isConcurrencySafe: () => true,
    // The host arms a deadline only for a definition that declares one, and it
    // sits above every budget this tool accepts so the plugin's own reporting
    // wins: a paid image is not lost to a host-side cut.
    timeoutMs: imageToolTimeoutMs(config),
    async execute(args, exec) {
      const options = parseArgs(args, config)
      const apiKey = await resolveApiKey(ctx, config.apiKeyEnv)
      const directory = await outputDirectory(ctx, config.outputDir, args.output_dir, exec, 'qwen-images')
      const attachments = ctx.get('attachments')
      // Only ask the model route about image input when an attachment could use it.
      const acceptsImages = attachments !== undefined && await routeAcceptsImages(ctx, exec)

      // One call budget, minus a download reserve: a finished image must still be
      // fetched after the budget expires, because its URL is short-lived and the
      // generation was already billed.
      // A per-call budget the model can actually change: the configured default
      // stays the safe one, but a slow model may be given a longer window when the
      // host allows it. The host still owns the real ceiling, so a budget past it
      // is warned about rather than silently accepted.
      const budget = options.timeoutMs ?? config.timeoutMs
      const warnings = []
      // The declared deadline covers the whole accepted range, so a long budget
      // is honoured; the cost is a turn that waits that long for an answer.
      if (budget > config.timeoutMs) {
        warnings.push('timeout_ms (' + Math.round(budget / 1000) + 's) is longer than the configured default (' + Math.round(config.timeoutMs / 1000) + 's), so this turn waits longer for an answer; split the batch instead when several images are wanted.')
      }
      // Local reference images become data URLs here, so the payload ceiling the
      // service enforces is checked before a billed request is sent.
      const reference = await resolveReferenceImages(options, await sessionDirectory(ctx, exec), config)
      let size = options.size
      let sizeWasDerived = false
      if (reference.sizes.length > 0 && args.size === undefined) {
        const shape = sizeForShape(reference.sizes[0]?.width, reference.sizes[0]?.height)
        if (shape !== undefined && shape !== size) {
          size = shape
          sizeWasDerived = true
        }
      }
      if (sizeWasDerived) {
        warnings.push('size was derived from the reference image (' + size + ') so the edit keeps its shape; pass size to override.')
      }
      const callDeadline = Date.now() + budget
      const reserve = Math.min(DOWNLOAD_RESERVE_MS, Math.floor(budget / 4))
      const generationTimeout = AbortSignal.timeout(Math.max(1_000, budget - reserve))
      const signal = combineSignals(exec.signal, generationTimeout)
      const request = {
        baseUrl: config.baseUrl,
        apiKey,
        model: options.model,
        size,
        negativePrompt: options.negativePrompt,
        seed: options.seed,
        watermark: options.watermark,
        promptExtend: options.promptExtend,
        images: reference.images,
        editRegion: options.editRegion,
        signal,
      }

      // Negative prompts are a qwen-image-3.0-series parameter and the other
      // models reject unknown parameters, so the field is dropped there; report
      // that instead of letting the caller believe the constraint took effect.
      // Models outside the qwen-image-3.0 series have no negative-prompt field and
      // reject unknown parameters. Dropping the constraint silently would make the
      // caller believe it took effect, so it is folded into the prompt text and the
      // rewrite is reported.
      let negativeMerged = false
      if (options.negativePrompt !== undefined && !options.model.startsWith('qwen-image-3.')) {
        negativeMerged = true
        warnings.push('negative_prompt was merged into the prompt for ' + options.model + ': only the qwen-image-3.0 series takes it as a separate field.')
      }
      if (options.negativePromptWasTrimmed) {
        warnings.push('negative_prompt was cut to its first 500 characters; shorten it so the whole constraint is sent.')
      }

      const mergeNegative = (text) => (negativeMerged
        ? text + String.fromCharCode(10, 10) + 'Avoid: ' + options.negativePrompt
        : text)
      if (options.prompts !== undefined) {
        for (const entry of options.prompts) {
          if (entry.length > MAX_PROMPT_CHARS) {
            warnings.push('a prompt is ' + entry.length + ' characters; the service may truncate it (keeping the first ~' + MAX_PROMPT_CHARS + ').')
            break
          }
        }
      } else if (options.prompt.length > MAX_PROMPT_CHARS) {
        warnings.push('the prompt is ' + options.prompt.length + ' characters; the service may truncate it (keeping the first ~' + MAX_PROMPT_CHARS + ').')
      }
      const prompts = (options.prompts ?? [options.prompt]).map(mergeNegative)
      const requestOne = (prompt, count) => withRetry(
        () => requestGeneration({ ...request, prompt, count }),
        signal,
        IMAGE_RETRY,
      )

      // One request per prompt. A model that rejects the batch count field is
      // retried as N single requests, and finished images are kept even when a
      // sibling request fails, so a paid result is never thrown away.
      const batches = await mapSettled(prompts, IMAGE_BATCH_CONCURRENCY, async (prompt, promptIndex) => {
        try {
          return { promptIndex, prompt, bodies: [await requestOne(prompt, options.count)] }
        } catch (error) {
          if (options.count <= 1 || !isBatchCountRejected(error)) throw error
          const settled = await Promise.allSettled(
            Array.from({ length: options.count }, () => requestOne(prompt, 1)),
          )
          const bodies = settled.filter((entry) => entry.status === 'fulfilled').map((entry) => entry.value)
          const failures = settled.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason)
          if (bodies.length === 0) throw failures[0] ?? error
          warnings.push('the service rejected the batch count for prompt ' + (promptIndex + 1) + '; fell back to single requests (' + bodies.length + ' of ' + options.count + ' succeeded).')
          return { promptIndex, prompt, bodies }
        }
      })

      // A cancelled tool call is not a partial success: surface the cancellation
      // so the host reports it as cancelled instead of returning warnings.
      if (exec.signal?.aborted) {
        const cancelled = batches.find((entry) => entry.status === 'rejected')
        throw isAbortError(cancelled?.reason) ? cancelled.reason : abortError()
      }

      const produced = []
      let rewriteStatus
      for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
        const outcome = batches[batchIndex]
        if (outcome.status === 'rejected') {
          const reason = outcome.reason
          // The summary names the prompt so a batch failure is actionable without
          // re-reading the call: which subject was lost, not just which index.
          const summary = batches[batchIndex]?.value?.prompt ?? options.prompts?.[batchIndex] ?? ''
          const excerpt = summary.length > 40 ? summary.slice(0, 40) + '...' : summary
          warnings.push('prompt ' + (batchIndex + 1) + ' of ' + batches.length + ' failed: ' + (isAbortError(reason)
            ? 'the ' + Math.round(budget / 1000) + 's image budget ran out before the service answered; split the call, pass a smaller batch, or raise timeout_ms'
            : (reason?.message ?? String(reason)))
            + (excerpt === '' ? '' : ' — prompt "' + excerpt + '"'))
          continue
        }
        const { promptIndex, prompt, bodies } = outcome.value
        bodies.forEach((body, copyIndex) => {
          const entries = imageEntriesOf(body)
          if (rewriteStatus === undefined) rewriteStatus = entries.rewriteStatus
          const usage = body?.usage ?? {}
          const requestId = body?.request_id
          entries.images.forEach((source, imageIndex) => {
            produced.push({
              source,
              usage,
              requestId,
              prompt,
              promptIndex,
              slot: promptIndex * options.count + copyIndex + imageIndex,
            })
          })
        })
      }
      if (produced.length === 0) {
        const firstFailure = batches.find((entry) => entry.status === 'rejected')
        if (firstFailure !== undefined) {
          const reason = firstFailure.reason
          // A budget expiry deserves its own code: "split the batch" is
          // actionable, a bare timeout exception is not.
          if (generationTimeout.aborted && isAbortError(reason) && !exec.signal?.aborted) {
            throw new QwenImageError(
              'the ' + Math.round(budget / 1000) + 's image budget ran out before any image arrived; '
                + 'split the call (fewer prompts per call), retry later, or pass a larger timeout_ms',
              'QWEN_IMAGE_TIMEOUT',
            )
          }
          throw reason instanceof Error ? reason : new QwenImageError(String(reason), 'QWEN_IMAGE_REQUEST_FAILED')
        }
        throw new QwenImageError('the service returned no image; retry with a different prompt or model', 'QWEN_IMAGE_NO_IMAGE')
      }

      await mkdir(directory, { recursive: true })
      const batch = stamp()
      // Generation may have consumed its whole budget; the download phase gets
      // its own short window so already paid images still reach the disk.
      const downloadBudget = Math.min(DOWNLOAD_CEILING_MS, Math.max(DOWNLOAD_FLOOR_MS, callDeadline - Date.now()))
      const downloadSignal = combineSignals(exec.signal, AbortSignal.timeout(downloadBudget))
      // Downloading is the slow half and the images are independent, so every
      // file is fetched at once; naming and writing stay sequential because the
      // exclusive-create name check is what keeps concurrent calls apart.
      const downloads = await Promise.all(produced.map(async (item) => {
        try {
          const downloaded = await withRetry(
            () => downloadImage(item.source, downloadSignal, config.maxImageBytes),
            downloadSignal,
            IMAGE_RETRY,
          )
          return { ...item, ...downloaded }
        } catch (error) {
          return { ...item, error }
        }
      }))
      // A cancelled call must not finish as a failed download; report it as the
      // cancellation it is.
      if (exec.signal?.aborted) throw abortError()

      const saved = []
      const manifest = []
      for (const item of downloads) {
        if (item.error !== undefined) {
          warnings.push('image from ' + shortSource(item.source) + ' could not be downloaded: ' + (isAbortError(item.error)
            ? 'the download window closed before the file arrived; the service URL may already have expired'
            : (item.error?.message ?? String(item.error))))
          continue
        }
        const fallbackStem = 'qwen_' + batch + '_' + (item.slot + 1)
        const stem = options.namePrefixes === undefined
          ? fallbackStem
          : options.namePrefixIsList
            ? (options.namePrefixes[item.slot] ?? fallbackStem)
            : options.namePrefixes[0] + '_' + String(item.slot + 1).padStart(2, '0')
        const file = await writeUniqueFile(directory, stem, extensionOf(item.mediaType), item.data)
        const entry = { path: file, bytes: item.data.byteLength, mediaType: item.mediaType, promptIndex: item.promptIndex }
        if (acceptsImages && attachments !== undefined) {
          try {
            const ref = await attachments.saveImage({ data: item.data, mediaType: item.mediaType, name: baseNameOf(file) })
            entry.attachmentId = ref.attachmentId
            // The attachment service normalizes the bytes it keeps, so the
            // durable reference carries the stored size that the request path
            // verifies against; the saved file keeps the downloaded size.
            entry.attachmentBytes = ref.bytes
            entry.width = ref.width
            entry.height = ref.height
            // Only replace the recorded type when the store reports one; the
            // saved file keeps the extension of the type it was downloaded as.
            if (isNonBlankString(ref.mediaType)) entry.mediaType = ref.mediaType
          } catch (error) {
            // A refused attachment still leaves the saved file for the model to read,
            // but silence would leave the caller wondering why no image block showed.
            warnings.push('image saved to disk but could not be attached for display: ' + (error?.message ?? String(error)))
          }
        }
        if (entry.width === undefined) {
          const width = item.usage.output_width ?? item.usage.width
          const height = item.usage.output_height ?? item.usage.height
          if (Number.isInteger(width) && Number.isInteger(height)) {
            entry.width = width
            entry.height = height
          }
        }
        saved.push(entry)
        manifest.push({
          createdAt: new Date().toISOString(),
          kind: 'image',
          file,
          prompt: item.prompt,
          promptIndex: item.promptIndex,
          model: options.model,
          size: options.size,
          seed: options.seed,
          negativePrompt: options.negativePrompt,
          promptExtend: options.promptExtend,
          watermark: options.watermark,
          requestId: item.requestId,
          width: entry.width,
          height: entry.height,
          bytes: entry.bytes,
          mediaType: entry.mediaType,
        })
      }
      if (saved.length === 0) {
        const failed = downloads.find((item) => item.error !== undefined)
        throw new QwenImageError(
          'no image could be saved: ' + (failed?.error?.message ?? 'every download failed')
            + (failed?.source === undefined ? '' : ' (source: ' + shortSource(failed.source) + ')'),
          'QWEN_IMAGE_DOWNLOAD_FAILED',
        )
      }

      let manifestPath = join(directory, MANIFEST_FILE)
      try {
        manifestPath = await appendManifest(directory, manifest)
      } catch (error) {
        warnings.push('the generation manifest could not be written: ' + (error?.message ?? String(error)))
      }
      return {
        model: options.model,
        images: saved,
        manifestPath,
        ...warnings.length === 0 ? {} : { warnings },
        ...rewriteStatus === undefined ? {} : { rewriteStatus },
      }
    },
    presentCall(args) {
      const input = args !== null && typeof args === 'object' ? args : {}
      return {
        card: 'generic',
        title: `Generate image (${typeof input.model === 'string' ? input.model : config.defaultModel})`,
        kind: 'other',
        rawInput: {
          prompt: typeof input.prompt === 'string' ? input.prompt : Array.isArray(input.prompts) ? input.prompts.join(' / ') : undefined,
          size: typeof input.size === 'string' ? input.size : config.defaultSize,
        },
      }
    },
  })
}
