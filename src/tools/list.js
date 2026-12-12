/**
 * Registers `qwen_image_list`: reads back the JSONL manifest of everything the
 * image tool already produced in an output directory.
 *
 * @module dsh-qwen-image/tools/list
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LIST_TIMEOUT_MS, MANIFEST_FILE } from '../config.js'
import { ImageArgsError } from '../errors.js'
import { isNonBlankString } from '../util.js'
import { outputDirectory } from '../workspace.js'

/** Register this tool against the host registry. */
export function registerListTool(ctx, config) {
  ctx.tools.register({
    name: 'qwen_image_list',
    description: 'List what qwen_image_generate already produced in an output directory: the entries of its '
      + '.manifest.jsonl ledger (newest last), each with the file path, prompt, model and byte count. '
      + 'Use it to rediscover earlier generations without re-reading the workspace.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        output_dir: {
          type: 'string',
          description: 'Directory holding the .manifest.jsonl ledger; relative paths resolve against the session directory. Defaults to qwen-images under it.',
        },
        limit: {
          type: 'integer',
          description: 'How many of the newest entries to return, 1 through 50. Defaults to 10.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['directory', 'entries', 'total'],
        properties: {
          directory: { type: 'string', description: 'Directory the ledger was read from.' },
          manifestPath: { type: 'string', description: 'Path of the ledger file.' },
          entries: {
            type: 'array',
            description: 'Newest entries last, each describing one generated file.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', description: 'image or video.' },
                file: { type: 'string', description: 'Saved file path.' },
                prompt: { type: 'string', description: 'Prompt that produced the file.' },
                model: { type: 'string', description: 'Model that produced the file.' },
                createdAt: { type: 'string', description: 'ISO timestamp recorded with the entry.' },
                width: { type: 'integer', description: 'Pixel width, when recorded.' },
                height: { type: 'integer', description: 'Pixel height, when recorded.' },
                bytes: { type: 'integer', description: 'Saved byte size, when recorded.' },
              },
            },
          },
          total: { type: 'integer', description: 'How many entries the ledger holds in total.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: '<generatedFiles directory="' + value.directory + '" total="' + value.total + '">' + String.fromCharCode(10)
          + (value.entries.length === 0
            ? '(no entries)'
            : value.entries.map((entry) => '- [' + (entry.kind ?? 'image') + '] ' + entry.file
              + (entry.model === undefined ? '' : ' (' + entry.model + ')')).join(String.fromCharCode(10)))
          + String.fromCharCode(10) + '</generatedFiles>',
      }],
      presentationMeta: (_args, value) => ({ paths: value.entries.map((entry) => entry.file) }),
    },
    isConcurrencySafe: () => true,
    // One local ledger read: the declared deadline only guards a stuck
    // filesystem, never a legitimate call.
    timeoutMs: LIST_TIMEOUT_MS,
    async execute(args, exec) {
      const directory = await outputDirectory(ctx, config.outputDir, args?.output_dir, exec, 'qwen-images')
      const limit = args?.limit === undefined ? 10 : args.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new ImageArgsError('limit must be an integer from 1 to 50')
      }
      const manifestPath = join(directory, MANIFEST_FILE)
      let text = ''
      try {
        text = await readFile(manifestPath, 'utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        return { directory, entries: [], total: 0 }
      }
      const records = []
      for (const line of text.split(String.fromCharCode(10))) {
        if (line.trim() === '') continue
        try {
          records.push(JSON.parse(line))
        } catch {
          // A hand-edited or truncated line must not hide the rest of the ledger.
        }
      }
      const entries = records.slice(-limit).map((record) => {
        const entry = { kind: record.kind ?? 'image', file: record.file }
        if (isNonBlankString(record.prompt)) entry.prompt = record.prompt
        if (isNonBlankString(record.model)) entry.model = record.model
        if (isNonBlankString(record.createdAt)) entry.createdAt = record.createdAt
        if (Number.isInteger(record.width)) entry.width = record.width
        if (Number.isInteger(record.height)) entry.height = record.height
        if (Number.isInteger(record.bytes)) entry.bytes = record.bytes
        return entry
      })
      const result = { directory, entries, total: records.length }
      if (records.length > 0) result.manifestPath = manifestPath
      return result
    },
    presentCall() {
      return { card: 'generic', title: 'List generated files', kind: 'other' }
    },
  })
}
