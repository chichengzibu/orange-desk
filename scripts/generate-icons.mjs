import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

/**
 * 像素橘子图标生成器（零依赖）。
 * 16x16 像素稿按整数倍放大，生成窗口/托盘 PNG 与多尺寸 ICO。
 */

const art = [
  '................',
  '.......gg.......',
  '......gGGg......',
  '.....gGGgg......',
  '....oooooodoo...',
  '...ollooogddoo..',
  '..ollooooogdddoo',
  '..ollooooogdddo.',
  '..ollooooogdddo.',
  '..ollooooogdddo.',
  '..ollooooogdddo.',
  '...olloooogddo..',
  '...ollooogddo...',
  '....olloogdo....',
  '.....oogdo......',
  '......ooo.......',
]

const palette = {
  o: [247, 147, 30, 255],
  l: [255, 184, 77, 255],
  d: [194, 90, 24, 255],
  g: [46, 125, 50, 255],
  G: [102, 187, 106, 255],
}

const crcTable = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let c = -1
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const name = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0)
  return Buffer.concat([length, name, data, crc])
}

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function renderPng(size) {
  const scale = size / 16
  const stride = size * 4
  const raw = Buffer.alloc(size * (stride + 1))
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    const sourceY = Math.min(15, Math.floor(y / scale))
    for (let x = 0; x < size; x += 1) {
      const sourceX = Math.min(15, Math.floor(x / scale))
      const color = palette[art[sourceY][sourceX]] ?? [0, 0, 0, 0]
      const offset = rowStart + 1 + x * 4
      raw[offset] = color[0]
      raw[offset + 1] = color[1]
      raw[offset + 2] = color[2]
      raw[offset + 3] = color[3]
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function renderIco(sizes) {
  const images = sizes.map((size) => ({ size, data: renderPng(size) }))
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = 6 + 16 * images.length
  const entries = images.map(({ size, data }) => {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += data.length
    return entry
  })
  return Buffer.concat([header, ...entries, ...images.map((image) => image.data)])
}

const assetDir = join(process.cwd(), 'packages', 'desktop', 'assets')
mkdirSync(assetDir, { recursive: true })
writeFileSync(join(assetDir, 'icon.png'), renderPng(256))
writeFileSync(join(assetDir, 'icon-32.png'), renderPng(32))
writeFileSync(join(assetDir, 'icon.ico'), renderIco([16, 32, 48, 64, 128, 256]))
writeFileSync(join(assetDir, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges">
${art
  .map((row, y) =>
    [...row]
      .map((key, x) => {
        const color = palette[key]
        return color ? `<rect x="${x}" y="${y}" width="1" height="1" fill="#${color
          .slice(0, 3)
          .map((value) => value.toString(16).padStart(2, '0'))
          .join('')}"/>` : ''
      })
      .join(''),
  )
  .join('\n')}
</svg>
`)
console.log('已生成 packages/desktop/assets/icon.png / icon-32.png / icon.ico / icon.svg')
