// 从 packages/desktop/assets/icon.png（256x256 像素橘子）生成打包所需的全套图标资产：
// icon-512.png、icon-1024.png、icon.ico（16/24/32/48/64/128/256，内嵌 PNG）。
// 零依赖：手写 PNG（zlib inflate/deflate + CRC32）与 ICO 封装，最近邻缩放保持像素风。
import { readFileSync, writeFileSync } from 'node:fs'
import { inflateSync, deflateSync } from 'node:zlib'
import { join } from 'node:path'

const assets = join(process.cwd(), 'packages/desktop/assets')

// ---------- PNG 解码（仅处理 8bit RGBA/RGB，像素橘子源图即此类） ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function decodePng(path) {
  const buf = readFileSync(path)
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 文件')
  let offset = 8
  let width = 0
  let height = 0
  let colorType = 0
  let bitDepth = 0
  const idat = []
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const data = buf.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
        throw new Error(`不支持的 PNG（depth=${bitDepth}, color=${colorType}）`)
      }
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  const channels = colorType === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const pixels = new Uint8Array(width * height * 4)
  let previous = new Uint8Array(stride)
  let pos = 0
  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a)
    const pb = Math.abs(p - b)
    const pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++]
    const line = raw.subarray(pos, pos + stride)
    pos += stride
    const out = new Uint8Array(stride)
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0
      const b = previous[x]
      const c = x >= channels ? previous[x - channels] : 0
      let value = line[x]
      if (filter === 1) value += a
      else if (filter === 2) value += b
      else if (filter === 3) value += (a + b) >> 1
      else if (filter === 4) value += paeth(a, b, c)
      out[x] = value & 0xff
    }
    previous = out
    for (let x = 0; x < width; x++) {
      const src = x * channels
      const dst = (y * width + x) * 4
      pixels[dst] = out[src]
      pixels[dst + 1] = out[src + 1]
      pixels[dst + 2] = out[src + 2]
      pixels[dst + 3] = channels === 4 ? out[src + 3] : 255
    }
  }
  return { width, height, pixels }
}

// ---------- PNG 编码（RGBA，filter 0） ----------
function encodePng(width, height, pixels) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------- 最近邻缩放 ----------
function resizeNearest(source, size) {
  const out = new Uint8Array(size * size * 4)
  const scale = source.width / size
  for (let y = 0; y < size; y++) {
    const sy = Math.min(source.height - 1, Math.floor(y * scale))
    for (let x = 0; x < size; x++) {
      const sx = Math.min(source.width - 1, Math.floor(x * scale))
      const src = (sy * source.width + sx) * 4
      const dst = (y * size + x) * 4
      out[dst] = source.pixels[src]
      out[dst + 1] = source.pixels[src + 1]
      out[dst + 2] = source.pixels[src + 2]
      out[dst + 3] = source.pixels[src + 3]
    }
  }
  return out
}

// ---------- 生成 ----------
const source = decodePng(join(assets, 'icon.png'))
console.log(`源图 ${source.width}x${source.height}`)

for (const size of [512, 1024]) {
  const png = encodePng(size, size, resizeNearest(source, size))
  writeFileSync(join(assets, `icon-${size}.png`), png)
  console.log(`icon-${size}.png ${(png.length / 1024).toFixed(1)}KB`)
}

const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const images = icoSizes.map((size) => ({ size, png: encodePng(size, size, resizeNearest(source, size)) }))
const headerSize = 6 + 16 * images.length
let offset = headerSize
const entries = []
const bodies = []
for (const image of images) {
  const entry = Buffer.alloc(16)
  entry[0] = image.size >= 256 ? 0 : image.size
  entry[1] = image.size >= 256 ? 0 : image.size
  entry.writeUInt16LE(1, 4) // planes
  entry.writeUInt16LE(32, 6) // bit count
  entry.writeUInt32LE(image.png.length, 8)
  entry.writeUInt32LE(offset, 12)
  entries.push(entry)
  bodies.push(image.png)
  offset += image.png.length
}
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2) // type: icon
header.writeUInt16LE(images.length, 4)
const ico = Buffer.concat([header, ...entries, ...bodies])
writeFileSync(join(assets, 'icon.ico'), ico)
console.log(`icon.ico 含 ${icoSizes.join('/')} 共 ${images.length} 帧 ${(ico.length / 1024).toFixed(1)}KB`)
