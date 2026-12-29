// 从 packages/desktop/assets/icon-master.png（1024x1024 写实手绘橘子，米白噪点底）
// 生成全套图标资产：icon.png(256)、icon-32.png、icon-512.png、icon-1024.png、
// icon.ico（16/24/32/48/64/128/256 内嵌 PNG）与渲染层 logo.png。
// 零依赖：手写 PNG 解码/编码（zlib + CRC32）、ICO 封装、区域均值缩放。
// 处理步骤：去除右下角淡灰水印 → 洪泛抠除米白噪点背景（保留水彩投影）→ 包围盒裁剪 → 透明方形留白 → 区域均值缩放。
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { inflateSync, deflateSync } from 'node:zlib'
import { join } from 'node:path'

const assets = join(process.cwd(), 'packages/desktop/assets')
const rendererAssets = join(process.cwd(), 'packages/desktop/src/renderer/assets')

// ---------- PNG 解码（8bit RGBA/RGB） ----------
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

const source = decodePng(join(assets, 'icon-master.png'))
const { width, height, pixels } = source
console.log(`源图 ${width}x${height}`)

// ---------- 1. 去除右下角水印（果身/投影最远到 x≈880,y≈920；水印在 x>=735 且 y>=935） ----------
for (let y = 935; y < height; y++) {
  for (let x = 735; x < width; x++) {
    const d = (y * width + x) * 4
    const lum = (pixels[d] + pixels[d + 1] + pixels[d + 2]) / 3
    if (lum > 170) {
      pixels[d] = 252
      pixels[d + 1] = 252
      pixels[d + 2] = 252
    }
  }
}

// ---------- 2. 洪泛抠背景：从四边洪水填充，可穿过米白噪点（低饱和且较亮），停在深色投影与高饱和果实 ----------
const isBackgroundNoise = (x, y) => {
  const d = (y * width + x) * 4
  const r = pixels[d]
  const g = pixels[d + 1]
  const b = pixels[d + 2]
  const sat = Math.max(r, g, b) - Math.min(r, g, b)
  const lum = (r + g + b) / 3
  return sat <= 26 && lum >= 205
}
const bgMask = new Uint8Array(width * height)
const stack = []
for (let x = 0; x < width; x++) {
  if (isBackgroundNoise(x, 0)) stack.push(x)
  if (isBackgroundNoise(x, height - 1)) stack.push((height - 1) * width + x)
}
for (let y = 0; y < height; y++) {
  if (isBackgroundNoise(0, y)) stack.push(y * width)
  if (isBackgroundNoise(width - 1, y)) stack.push(y * width + width - 1)
}
for (const index of stack) bgMask[index] = 1
while (stack.length) {
  const index = stack.pop()
  const x = index % width
  const y = (index - x) / width
  const neighbors = [
    x > 0 ? index - 1 : -1,
    x < width - 1 ? index + 1 : -1,
    y > 0 ? index - width : -1,
    y < height - 1 ? index + width : -1,
  ]
  for (const n of neighbors) {
    if (n >= 0 && !bgMask[n] && isBackgroundNoise(n % width, (n - (n % width)) / width)) {
      bgMask[n] = 1
      stack.push(n)
    }
  }
}
const alpha = new Uint8Array(width * height)
for (let i = 0; i < width * height; i++) alpha[i] = bgMask[i] ? 0 : 255
// 3x3 均值一次，软化边缘抗锯齿
const soft = new Uint8Array(width * height)
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    let sum = 0
    let count = 0
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
        sum += alpha[ny * width + nx]
        count++
      }
    }
    soft[y * width + x] = Math.round(sum / count)
  }
}
for (let i = 0; i < width * height; i++) pixels[i * 4 + 3] = soft[i]

// ---------- 3. 包围盒与方形裁剪 ----------
let minX = width
let maxX = -1
let minY = height
let maxY = -1
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    if (soft[y * width + x] > 12) {
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
}
const boxWidth = maxX - minX + 1
const boxHeight = maxY - minY + 1
const side = Math.max(boxWidth, boxHeight)
const pad = Math.round(side * 0.06)
const canvasSize = side + pad * 2
console.log(`内容包围盒 ${boxWidth}x${boxHeight}，方形画布 ${canvasSize}`)
const canvas = new Uint8Array(canvasSize * canvasSize * 4)
const offsetX = Math.round((canvasSize - boxWidth) / 2)
const offsetY = Math.round((canvasSize - boxHeight) / 2)
for (let y = 0; y < boxHeight; y++) {
  for (let x = 0; x < boxWidth; x++) {
    const src = ((minY + y) * width + (minX + x)) * 4
    const dst = ((offsetY + y) * canvasSize + (offsetX + x)) * 4
    canvas[dst] = pixels[src]
    canvas[dst + 1] = pixels[src + 1]
    canvas[dst + 2] = pixels[src + 2]
    canvas[dst + 3] = pixels[src + 3]
  }
}

// ---------- 4. 区域均值缩放（保水彩渐变平滑） ----------
function resizeArea(sourcePixels, sourceSize, size) {
  const out = new Uint8Array(size * size * 4)
  const scale = sourceSize / size
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y * scale)
    const y1 = Math.min(sourceSize, Math.max(y0 + 1, Math.ceil((y + 1) * scale)))
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * scale)
      const x1 = Math.min(sourceSize, Math.max(x0 + 1, Math.ceil((x + 1) * scale)))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let count = 0
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const d = (sy * sourceSize + sx) * 4
          const alphaValue = sourcePixels[d + 3]
          // 预乘颜色求均值，避免透明区把边缘拉灰
          r += (sourcePixels[d] * alphaValue) / 255
          g += (sourcePixels[d + 1] * alphaValue) / 255
          b += (sourcePixels[d + 2] * alphaValue) / 255
          a += alphaValue
          count++
        }
      }
      const dst = (y * size + x) * 4
      const na = a / count
      if (na > 0) {
        // 预乘均值还原：非预乘颜色 = 预乘均值 / 平均 alpha
        out[dst] = Math.min(255, Math.round(r / count / (na / 255)))
        out[dst + 1] = Math.min(255, Math.round(g / count / (na / 255)))
        out[dst + 2] = Math.min(255, Math.round(b / count / (na / 255)))
      }
      out[dst + 3] = Math.round(na)
    }
  }
  return out
}

function renderPng(size) {
  return encodePng(size, size, resizeArea(canvas, canvasSize, size))
}

for (const size of [256, 32, 192, 512, 1024]) {
  const png = renderPng(size)
  const name = size === 256 ? 'icon.png' : `icon-${size}.png`
  writeFileSync(join(assets, name), png)
  console.log(`${name} ${(png.length / 1024).toFixed(1)}KB`)
}

const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const images = icoSizes.map((size) => ({ size, png: renderPng(size) }))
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

// 渲染层左上角 / 关于页 logo 复用同一枚 256 图标
copyFileSync(join(assets, 'icon.png'), join(rendererAssets, 'logo.png'))
console.log('已同步 renderer/assets/logo.png')
