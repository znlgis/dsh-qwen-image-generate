/**
 * Unit tests for the media module: container sniffing, pixel dimensions, the
 * data-URL helpers, file-name formatting and shape-preserving size derivation.
 *
 * These functions are pure, so every branch is exercised directly instead of
 * being reached through a tool call that would need a stub to get there.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  dataUrlDimensions,
  dataUrlOf,
  extensionOf,
  imageDimensionsOf,
  sanitizeFileStem,
  sizeForShape,
  sniffMediaType,
  sniffVideoType,
} from '../src/media.js'
import { SIZE_PRESETS } from '../src/config.js'

/** A PNG signature plus an IHDR header carrying the given size. */
const pngOf = (width, height) => {
  const header = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12, 'latin1')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  header[24] = 8
  header[25] = 6
  return header
}

/** A GIF logical screen descriptor: signature, then a little-endian u16 pair. */
const gifOf = (width, height) => {
  const data = Buffer.alloc(13)
  Buffer.from('GIF89a', 'latin1').copy(data, 0)
  data.writeUInt16LE(width, 6)
  data.writeUInt16LE(height, 8)
  return data
}

/** A RIFF/WEBP container carrying the given chunk marker at offset 12. */
const webpOf = (chunk, size = 40) => {
  const data = Buffer.alloc(size)
  Buffer.from('RIFF', 'latin1').copy(data, 0)
  data.writeUInt32LE(size - 8, 4)
  Buffer.from('WEBP', 'latin1').copy(data, 8)
  Buffer.from(chunk, 'latin1').copy(data, 12)
  return data
}

/**
 * A baseline JPEG whose first segment is a 16-byte APP0 header and whose second
 * is SOF0. The segment length includes its own two bytes, so the frame marker
 * starts at 2 + 2 + 16.
 */
const jpegOf = (width, height) => {
  const data = Buffer.alloc(40)
  data[0] = 0xff
  data[1] = 0xd8 // SOI
  data[2] = 0xff
  data[3] = 0xe0 // APP0
  data.writeUInt16BE(16, 4) // segment length
  const frame = 20
  data[frame] = 0xff
  data[frame + 1] = 0xc0 // SOF0
  data.writeUInt16BE(17, frame + 2)
  data[frame + 4] = 8 // precision
  data.writeUInt16BE(height, frame + 5)
  data.writeUInt16BE(width, frame + 7)
  return data
}

test('sniffing identifies every image container it claims to support', () => {
  assert.equal(sniffMediaType(pngOf(8, 8)), 'image/png')
  assert.equal(sniffMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(sniffMediaType(gifOf(4, 4)), 'image/gif')
  assert.equal(sniffMediaType(webpOf('VP8X')), 'image/webp')
})

test('sniffing rejects bytes that match no image container', () => {
  assert.equal(sniffMediaType(Buffer.from('not an image', 'latin1')), undefined)
  assert.equal(sniffMediaType(Buffer.alloc(0)), undefined)
  // RIFF alone is not WebP: the WEBP marker at offset 8 is what decides.
  const riff = Buffer.alloc(12)
  Buffer.from('RIFF', 'latin1').copy(riff, 0)
  assert.equal(sniffMediaType(riff), undefined)
})

test('video sniffing identifies mp4 and webm and rejects the rest', () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1')])
  assert.equal(sniffVideoType(mp4), 'video/mp4')
  assert.equal(sniffVideoType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])), 'video/webm')
  assert.equal(sniffVideoType(Buffer.from('short', 'latin1')), undefined)
  // A short buffer must not read past its end even when it starts like an mp4.
  assert.equal(sniffVideoType(Buffer.from([0, 0, 0, 24, 0x66, 0x74])), undefined)
})

test('PNG, GIF, WebP and JPEG dimensions come back from their headers', () => {
  assert.deepEqual(imageDimensionsOf(pngOf(1024, 768)), { width: 1024, height: 768 })
  assert.deepEqual(imageDimensionsOf(gifOf(320, 240)), { width: 320, height: 240 })
  assert.deepEqual(imageDimensionsOf(jpegOf(640, 480)), { width: 640, height: 480 })
})

test('all three WebP chunk layouts are decoded', () => {
  const vp8x = webpOf('VP8X')
  vp8x.writeUIntLE(1279, 24, 3)
  vp8x.writeUIntLE(719, 27, 3)
  assert.deepEqual(imageDimensionsOf(vp8x), { width: 1280, height: 720 })

  const vp8 = webpOf('VP8 ')
  vp8.writeUInt16LE(640, 26)
  vp8.writeUInt16LE(480, 28)
  assert.deepEqual(imageDimensionsOf(vp8), { width: 640, height: 480 })

  const vp8l = webpOf('VP8L')
  vp8l[21] = 100
  vp8l[22] = 0x02
  vp8l[23] = 0
  vp8l[24] = 0
  const dims = imageDimensionsOf(vp8l)
  assert.equal(typeof dims?.width, 'number')
  assert.equal(typeof dims?.height, 'number')
})

test('an unknown WebP chunk reports no size instead of guessing', () => {
  assert.equal(imageDimensionsOf(webpOf('ZZZZ')), undefined)
})

test('a JPEG with padding inside a segment still parses', () => {
  // An APP0 whose declared length stops one byte short of the next marker, so the
  // walker lands on a non-0xFF byte and must advance one byte at a time until it
  // reaches SOF0. Without that branch the padded stream would be misread.
  const data = Buffer.alloc(48)
  data[0] = 0xff
  data[1] = 0xd8
  data[2] = 0xff
  data[3] = 0xe0
  data.writeUInt16BE(6, 4)
  data[10] = 0x00
  data[11] = 0xff
  data[12] = 0xc0
  data.writeUInt16BE(17, 13)
  data[15] = 8
  data.writeUInt16BE(200, 16)
  data.writeUInt16BE(300, 18)
  assert.deepEqual(imageDimensionsOf(data), { width: 300, height: 200 })
})

test('a JPEG whose segments are restart markers or standalone is skipped', () => {
  const data = Buffer.alloc(40)
  data[0] = 0xff
  data[1] = 0xd8
  data[2] = 0xff
  data[3] = 0xd0 // RST0: no length field, walker advances two bytes
  data[4] = 0xff
  data[5] = 0xc0 // SOF0
  data.writeUInt16BE(17, 6)
  data.writeUInt16BE(90, 9)
  data.writeUInt16BE(160, 11)
  assert.deepEqual(imageDimensionsOf(data), { width: 160, height: 90 })
})

test('a truncated or unrecognised header reports no size', () => {
  assert.equal(imageDimensionsOf(Buffer.from([0xff, 0xd8, 0xff])), undefined)
  assert.equal(imageDimensionsOf(Buffer.alloc(4)), undefined)
  assert.equal(imageDimensionsOf(Buffer.from('RIFF____WEBP', 'latin1')), undefined)
})

test('data URL dimensions are read from a bounded prefix', () => {
  const url = dataUrlOf(pngOf(640, 480), 'image/png')
  assert.deepEqual(dataUrlDimensions(url), { width: 640, height: 480 })
  // A payload whose length is not a multiple of four is trimmed to a quantum
  // boundary rather than decoded with a broken tail.
  const padded = url + 'AAAA'
  assert.deepEqual(dataUrlDimensions(padded), { width: 640, height: 480 })
})

test('a data URL without a comma or without base64 reports no size', () => {
  assert.equal(dataUrlDimensions('data:image/png;base64'), undefined)
  assert.equal(dataUrlDimensions('data:image/png,AAAA'), undefined)
})

test('dataUrlOf round-trips the bytes it is given', () => {
  const png = pngOf(16, 16)
  const url = dataUrlOf(png, 'image/png')
  assert.ok(url.startsWith('data:image/png;base64,'))
  assert.deepEqual(Buffer.from(url.split(',')[1], 'base64'), png)
})

test('extensions follow the media type and fall back to the family default', () => {
  assert.equal(extensionOf('image/png'), '.png')
  assert.equal(extensionOf('image/jpeg'), '.jpg')
  assert.equal(extensionOf('image/webp'), '.webp')
  assert.equal(extensionOf('image/gif'), '.gif')
  assert.equal(extensionOf('video/webm'), '.webm')
  assert.equal(extensionOf('video/mp4'), '.mp4')
  assert.equal(extensionOf('application/octet-stream'), '.png')
})

test('size derivation matches a preset within the shape tolerance', () => {
  assert.equal(sizeForShape(1280, 720), '1280*720')
  assert.equal(sizeForShape(2560, 1440), '1280*720')
  assert.equal(sizeForShape(1024, 1024), '1024*1024')
  // A panorama is too far from every preset to claim the same shape.
  assert.equal(sizeForShape(4000, 500), undefined)
})

test('size derivation rejects values a size string could not represent', () => {
  assert.equal(sizeForShape(0, 100), undefined)
  assert.equal(sizeForShape(100, 0), undefined)
  assert.equal(sizeForShape(-10, 10), undefined)
  assert.equal(sizeForShape(10.5, 10), undefined)
  assert.equal(sizeForShape(Number.NaN, 10), undefined)
})

test('every preset is a width*height pair that parses', () => {
  for (const preset of SIZE_PRESETS) {
    const [width, height] = preset.split('*').map(Number)
    assert.ok(Number.isInteger(width) && Number.isInteger(height), preset)
    assert.ok(width > 0 && height > 0, preset)
  }
})

test('a file stem is stripped of separators, control characters and padding', () => {
  assert.equal(sanitizeFileStem('cat'), 'cat')
  assert.equal(sanitizeFileStem('a/b\\c'), 'a_b_c')
  assert.equal(sanitizeFileStem('  spaced  '), 'spaced')
  assert.equal(sanitizeFileStem('..hidden..'), 'hidden')
  assert.equal(sanitizeFileStem('a\u0000b'), 'a_b')
  assert.equal(sanitizeFileStem('a:b*c?d"e<f>g|h'), 'a_b_c_d_e_f_g_h')
})

test('a stem that cannot name a file is refused', () => {
  assert.equal(sanitizeFileStem(''), undefined)
  assert.equal(sanitizeFileStem('...'), undefined)
  assert.equal(sanitizeFileStem('/'), undefined)
  assert.equal(sanitizeFileStem('con'), undefined)
  assert.equal(sanitizeFileStem('NUL'), undefined)
  assert.equal(sanitizeFileStem('lpt9'), undefined)
  assert.equal(sanitizeFileStem('com0'), undefined)
})

test('a long stem is truncated to the documented length', () => {
  const stem = sanitizeFileStem('a'.repeat(200))
  assert.equal(stem.length, 60)
})

test('a header that cannot be read reports no size instead of throwing', () => {
  // An empty buffer gives the DataView a zero length, so the first offset read
  // would throw; the module must answer "unknown" rather than let it escape.
  assert.equal(imageDimensionsOf(Buffer.alloc(0)), undefined)
  // A four-byte "JPEG" whose segment length claims bytes that are not there.
  const truncated = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
  assert.equal(imageDimensionsOf(truncated), undefined)
})

test('a data URL whose payload carries no header reports no size', () => {
  assert.equal(dataUrlDimensions('data:image/png;base64,'), undefined)
})

test('asciiStems replaces every non-ASCII character', () => {
  assert.equal(sanitizeFileStem('cat猫', true), 'cat')
  assert.equal(sanitizeFileStem('猫', true), undefined)
  assert.equal(sanitizeFileStem('cat猫', false), 'cat猫')
})
