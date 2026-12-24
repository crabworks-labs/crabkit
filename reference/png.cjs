'use strict'
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
// 零依赖 PNG 解码（Node zlib + 逐行反滤波），SDK 自己的图像用例和宿主的跨引擎对照工具共用。
// 只接受 8 位真彩/带 alpha 的非隔行截图子集：IHDR/IDAT/pHYs/IEND 之外的一律拒绝，
// 每个 chunk 校 CRC，zlib 输出长度与行字节数都要对得上——读得出来才返回像素。
const fail = message => { throw new Error(message) }
// 只查叶子：文件必须是普通、未被链接的文件；祖先是用户自己的目录布局，不再逐级重验。
function plain(file) {
  file = path.resolve(file)
  const stat = fs.lstatSync(file)
  if (stat.isSymbolicLink() || stat.nlink > 1) fail(`Linked resource: ${file}`)
  if (!stat.isFile()) fail(`Required file: ${file}`)
  return stat
}
function readBytes(file, max = 64 * 1024 * 1024) {
  let stat
  try { stat = plain(file) } catch (error) { throw new Error(`Cannot read file ${file}: ${error.message}`) }
  if (stat.size > max) fail(`Resource size exceeds limit: ${file}`)
  const data = fs.readFileSync(file)
  if (data.length !== stat.size) fail(`Resource changed during read: ${file}`)
  return data
}
function crc(bytes) {
  let n = 0xffffffff
  for (const b of bytes) {
    n ^= b
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0)
  }
  return (n ^ 0xffffffff) >>> 0
}
function decodePng(file, bytes) {
  const data = bytes || readBytes(file, 16 * 1024 * 1024)
  if (data.length < 33 || !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) fail(`Invalid PNG signature: ${file}`)
  let offset = 8, width, height, channels, ended = false, haveIdat = false, afterIdat = false, havePhys = false
  const idat = []
  while (offset < data.length) {
    if (offset + 12 > data.length) fail(`Truncated PNG chunk: ${file}`)
    const size = data.readUInt32BE(offset), end = offset + size + 12
    if (end > data.length) fail(`Truncated PNG data: ${file}`)
    const tag = data.subarray(offset + 4, offset + 8)
    if (!tag.every(byte => (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)) || (tag[2] & 32)) fail(`Invalid PNG chunk type: ${file}`)
    const type = tag.toString('latin1'), chunk = data.subarray(offset + 8, end - 4)
    if (data.readUInt32BE(end - 4) !== crc(data.subarray(offset + 4, end - 4))) fail(`PNG CRC mismatch: ${file}`)
    if (offset === 8 && type !== 'IHDR') fail(`PNG first chunk is not IHDR: ${file}`)
    if (type === 'IHDR') {
      if (width !== undefined || size !== 13) fail(`Invalid PNG IHDR: ${file}`)
      width = chunk.readUInt32BE(0); height = chunk.readUInt32BE(4)
      if (!width || !height || width > 8192 || height > 8192 || width * height > 16 * 1024 * 1024) fail(`PNG dimensions exceed limit: ${file}`)
      if (chunk[8] !== 8 || ![2, 6].includes(chunk[9]) || chunk[10] || chunk[11] || chunk[12]) fail(`Unsupported PNG format: ${file}`)
      channels = chunk[9] === 6 ? 4 : 3
    } else if (type === 'IDAT') {
      if (afterIdat) fail(`Non-contiguous PNG IDAT: ${file}`)
      haveIdat = true; idat.push(chunk)
    } else if (type === 'IEND') {
      if (size || !haveIdat || end !== data.length) fail(`PNG missing data or trailing bytes: ${file}`)
      ended = true; break
    } else if (type === 'pHYs') {
      if (havePhys || haveIdat || size !== 9 || chunk[8] > 1) fail(`Invalid PNG pHYs metadata: ${file}`)
      havePhys = true
    } else {
      // This screenshot subset has no color/visibility/animation metadata. pHYs
      // alone is neutral to physical pixel comparisons and is validated above.
      if (haveIdat) afterIdat = true
      fail(`Unsupported PNG chunk: ${type}`)
    }
    offset = end
  }
  if (!ended) fail(`PNG missing IEND: ${file}`)
  const stride = width * channels, expected = (stride + 1) * height, compressed = Buffer.concat(idat)
  let inflated
  try { inflated = zlib.inflateSync(compressed, { maxOutputLength: expected + 1, info: true }) }
  catch (error) { throw new Error(`PNG zlib inflate: ${error.message}`) }
  if (inflated.engine.bytesWritten !== compressed.length) fail(`PNG compressed trailing bytes: ${file}`)
  const raw = inflated.buffer
  if (raw.length !== expected) fail(`PNG row length mismatch: ${file}`)
  const pixels = Buffer.alloc(width * height * channels)
  let p = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[p++]
    if (filter > 4) fail(`Invalid PNG filter: ${filter}`)
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x, a = x >= channels ? pixels[at - channels] : 0, b = y ? pixels[at - stride] : 0, c = y && x >= channels ? pixels[at - stride - channels] : 0
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c)
      const predicted = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]
      pixels[at] = (raw[p++] + predicted) & 255
    }
  }
  return { w: width, h: height, ch: channels, px: pixels }
}
function requireOpaque(image, label) {
  if (image.ch === 4) for (let i = 3; i < image.px.length; i += 4) {
    if (image.px[i] !== 255) fail(`PNG viewport must be opaque: ${label} pixel=${(i - 3) / 4} alpha=${image.px[i]}`)
  }
  return image
}
module.exports = { crc, decodePng, requireOpaque, readBytes }
