// 验证零依赖 QR 编码器（packages/desktop/src/renderer/services/qr-code.ts）。
// 编码器只产出布尔矩阵，round-trip 无法校验 Reed-Solomon 纠错码字，因此本脚本：
//  1) 用独立实现的解码器把矩阵还原回原文（覆盖版本 1–10 与容量边界）；
//  2) 对每个 RS 块做独立 GF(256) 长除整除校验（(data||ec) mod gen 必须为 0）；
//  3) 结构断言：三处寻像图形、时序图形、恒暗模块、各版本尺寸。
// 运行：electron.exe node_modules\tsx\dist\cli.mjs scripts\verify-qr.mjs
import { encodeQrMatrix } from '../packages/desktop/src/renderer/services/qr-code.ts'

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

// ---- 与编码器一致的版本/块结构表（纠错等级 M）----
const VERSION_SPECS = [
  { version: 1, totalCodewords: 26, dataCodewords: 16, ecPerBlock: 10, groups: [{ count: 1, data: 16 }], alignment: [], remainderBits: 0 },
  { version: 2, totalCodewords: 44, dataCodewords: 28, ecPerBlock: 16, groups: [{ count: 1, data: 28 }], alignment: [6, 18], remainderBits: 7 },
  { version: 3, totalCodewords: 70, dataCodewords: 44, ecPerBlock: 26, groups: [{ count: 1, data: 44 }], alignment: [6, 22], remainderBits: 7 },
  { version: 4, totalCodewords: 100, dataCodewords: 64, ecPerBlock: 18, groups: [{ count: 2, data: 32 }], alignment: [6, 26], remainderBits: 7 },
  { version: 5, totalCodewords: 134, dataCodewords: 86, ecPerBlock: 24, groups: [{ count: 2, data: 43 }], alignment: [6, 30], remainderBits: 7 },
  { version: 6, totalCodewords: 172, dataCodewords: 108, ecPerBlock: 16, groups: [{ count: 4, data: 27 }], alignment: [6, 34], remainderBits: 7 },
  { version: 7, totalCodewords: 196, dataCodewords: 124, ecPerBlock: 18, groups: [{ count: 4, data: 31 }], alignment: [6, 22, 38], remainderBits: 0 },
  { version: 8, totalCodewords: 242, dataCodewords: 154, ecPerBlock: 22, groups: [{ count: 2, data: 38 }, { count: 2, data: 39 }], alignment: [6, 24, 42], remainderBits: 0 },
  { version: 9, totalCodewords: 292, dataCodewords: 182, ecPerBlock: 22, groups: [{ count: 3, data: 36 }, { count: 2, data: 37 }], alignment: [6, 26, 46], remainderBits: 0 },
  { version: 10, totalCodewords: 346, dataCodewords: 216, ecPerBlock: 26, groups: [{ count: 4, data: 43 }, { count: 1, data: 44 }], alignment: [6, 28, 50], remainderBits: 0 },
]
const capacityBytes = (spec) => Math.floor((spec.dataCodewords * 8 - (spec.version < 10 ? 12 : 20)) / 8)

// ---- 独立 GF(256)（本原多项式 0x11D）----
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
}
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]])

/** 独立实现：多项式（降幂在前）对生成多项式取模，用于 RS 整除校验。 */
function polyMod(coeffs, gen) {
  const n = gen.length - 1
  const work = coeffs.slice()
  for (let i = 0; i + n < work.length; i++) {
    const factor = work[i]
    if (factor !== 0) {
      for (let j = 0; j <= n; j++) work[i + j] ^= mul(gen[j], factor)
    }
  }
  return work.slice(work.length - n)
}

/** 独立实现：RS 生成多项式（降幂在前）。 */
function rsGenerator(degree) {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = Array.from({ length: poly.length + 1 }, () => 0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= mul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

// ---- 功能区图（与编码器同规格，独立重写）----
function buildReserved(size, spec) {
  const reserved = Array.from({ length: size }, () => Array.from({ length: size }, () => false))
  const markFinder = (row, col) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = row + r
        const cc = col + c
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue
        reserved[rr][cc] = true
      }
    }
  }
  markFinder(0, 0)
  markFinder(0, size - 7)
  markFinder(size - 7, 0)
  for (let i = 8; i <= size - 9; i++) {
    reserved[6][i] = true
    reserved[i][6] = true
  }
  const last = size - 7
  for (const row of spec.alignment) {
    for (const col of spec.alignment) {
      if ((row === 6 && col === 6) || (row === 6 && col === last) || (row === last && col === 6)) continue
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) reserved[row + r][col + c] = true
      }
    }
  }
  for (let i = 0; i <= 5; i++) {
    reserved[i][8] = true
    reserved[8][i] = true
  }
  reserved[7][8] = true
  reserved[8][7] = true
  reserved[8][8] = true
  for (let i = 0; i < 8; i++) reserved[8][size - 1 - i] = true
  for (let i = 0; i < 7; i++) reserved[size - 7 + i][8] = true
  reserved[size - 8][8] = true
  if (spec.version >= 7) {
    for (let i = 0; i < 18; i++) {
      const row = Math.floor(i / 3)
      const col = size - 11 + (i % 3)
      reserved[row][col] = true
      reserved[col][row] = true
    }
  }
  return reserved
}

// ---- 独立掩码条件 ----
function maskCondition(mask, i, j) {
  switch (mask) {
    case 0: return (i + j) % 2 === 0
    case 1: return i % 2 === 0
    case 2: return j % 3 === 0
    case 3: return (i + j) % 3 === 0
    case 4: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0
    case 5: return (i * j) % 2 + (i * j) % 3 === 0
    case 6: return ((i * j) % 2 + (i * j) % 3) % 2 === 0
    case 7: return ((i * j) % 3 + (i + j) % 2) % 2 === 0
    default: return false
  }
}

/** 多项式 GF(2) 取模（用于格式信息 BCH 校验）。 */
function bchMod(value, generator, generatorDegree) {
  let v = value
  const top = 31 - Math.clz32(v)
  for (let bit = top; bit >= generatorDegree; bit--) {
    if ((v >>> bit) & 1) v ^= generator << (bit - generatorDegree)
  }
  return v
}

function readFormatInfo(grid, size) {
  // 从两份拷贝各读 15 位，XOR 0x5412 还原 BCH 码字，余式必须为 0。
  const readCopy = (positions) => {
    let value = 0
    for (let i = 0; i < 15; i++) {
      if (grid[positions[i][0]][positions[i][1]]) value |= 1 << i
    }
    return value ^ 0x5412
  }
  const vertical = []
  const horizontal = []
  for (let i = 0; i < 15; i++) {
    let vRow
    if (i < 6) vRow = i
    else if (i < 8) vRow = i + 1
    else vRow = size - 15 + i
    vertical.push([vRow, 8])
    let hCol
    if (i < 8) hCol = size - 1 - i
    else if (i === 8) hCol = 7
    else hCol = 14 - i
    horizontal.push([8, hCol])
  }
  const cwA = readCopy(vertical)
  const cwB = readCopy(horizontal)
  if (bchMod(cwA, 0x537, 10) !== 0) throw new Error('FORMAT_BCH_A')
  if (bchMod(cwB, 0x537, 10) !== 0) throw new Error('FORMAT_BCH_B')
  if (cwA !== cwB) throw new Error('FORMAT_COPY_MISMATCH')
  const data = cwA >>> 10
  return { ecBits: data >>> 3, mask: data & 0b111 }
}

function readDataBits(grid, reserved, size, mask) {
  const bits = []
  let upward = true
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j++) {
        const c = col - j
        if (reserved[row][c]) continue
        let bit = grid[row][c] ? 1 : 0
        if (maskCondition(mask, row, c)) bit ^= 1
        bits.push(bit)
      }
    }
    upward = !upward
  }
  return bits
}

function bitsToBytes(bits) {
  const bytes = []
  for (let i = 0; i + 7 < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]
    bytes.push(byte)
  }
  return bytes
}

function deinterleave(codewords, spec) {
  const blockDataSizes = []
  for (const group of spec.groups) {
    for (let i = 0; i < group.count; i++) blockDataSizes.push(group.data)
  }
  const dataSection = codewords.slice(0, spec.dataCodewords)
  const ecSection = codewords.slice(spec.dataCodewords)
  const blocks = blockDataSizes.map(() => [])
  const ecBlocks = blockDataSizes.map(() => [])
  let pos = 0
  const maxDataLen = Math.max(...blockDataSizes)
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < blockDataSizes.length; b++) {
      if (i < blockDataSizes[b]) blocks[b].push(dataSection[pos++])
    }
  }
  const numBlocks = blockDataSizes.length
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) ecBlocks[b].push(ecSection[i * numBlocks + b])
  }
  return { blocks, ecBlocks }
}

function decodeQrMatrix(grid) {
  const size = grid.length
  const version = (size - 17) / 4
  if (!Number.isInteger(version) || version < 1 || version > 10) throw new Error('BAD_VERSION')
  const spec = VERSION_SPECS[version - 1]
  const reserved = buildReserved(size, spec)
  const { ecBits, mask } = readFormatInfo(grid, size)
  if (ecBits !== 0b00) throw new Error('BAD_EC_LEVEL')
  const bits = readDataBits(grid, reserved, size, mask)
  const codewords = bitsToBytes(bits).slice(0, spec.totalCodewords)
  const { blocks, ecBlocks } = deinterleave(codewords, spec)
  // RS 整除校验：每块 (data||ec) 对生成多项式取模必须为 0。
  const gen = rsGenerator(spec.ecPerBlock)
  for (let b = 0; b < blocks.length; b++) {
    const remainder = polyMod([...blocks[b], ...ecBlocks[b]], gen)
    if (remainder.some((v) => v !== 0)) throw new Error(`RS_NOT_DIVISIBLE_BLOCK_${b}`)
  }
  const dataCodewords = blocks.flat()
  const streamBits = []
  for (const byte of dataCodewords) {
    for (let i = 7; i >= 0; i--) streamBits.push((byte >>> i) & 1)
  }
  let pos = 0
  const readBits = (n) => {
    let value = 0
    for (let i = 0; i < n; i++) value = (value << 1) | streamBits[pos++]
    return value
  }
  const mode = readBits(4)
  if (mode !== 0b0100) throw new Error('BAD_MODE')
  const length = readBits(version < 10 ? 8 : 16)
  const bytes = []
  for (let i = 0; i < length; i++) bytes.push(readBits(8))
  const text = new TextDecoder().decode(new Uint8Array(bytes))
  return { text, version, mask }
}

// ---- 结构断言 ----
function assertStructure(grid, version) {
  const size = grid.length
  const problems = []
  if (size !== version * 4 + 17) problems.push('size')
  const finderAt = (top, left) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const expected =
          r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)
        if (grid[top + r][left + c] !== expected) problems.push(`finder(${top},${left})`)
      }
    }
  }
  finderAt(0, 0)
  finderAt(0, size - 7)
  finderAt(size - 7, 0)
  for (let i = 8; i <= size - 9; i++) {
    if (grid[6][i] !== (i % 2 === 0)) problems.push('timing-row')
    if (grid[i][6] !== (i % 2 === 0)) problems.push('timing-col')
  }
  if (!grid[size - 8][8]) problems.push('dark-module')
  return problems
}

// ---- round-trip：覆盖版本 1–10 与容量边界 ----
const makeString = (n) => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.:/'
  let out = ''
  let seed = 12345
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    out += alphabet[seed % alphabet.length]
  }
  return out
}

const boundaryLengths = [1, 13, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106, 107, 122, 123, 152, 153, 180, 181, 213]
let roundTripFailures = 0
let versionMismatch = 0
for (const n of boundaryLengths) {
  const text = makeString(n)
  let expectedVersion = 0
  for (const spec of VERSION_SPECS) {
    if (n <= capacityBytes(spec)) {
      expectedVersion = spec.version
      break
    }
  }
  try {
    const grid = encodeQrMatrix(text)
    const problems = assertStructure(grid, expectedVersion)
    const decoded = decodeQrMatrix(grid)
    if (decoded.text !== text) roundTripFailures++
    if (decoded.version !== expectedVersion) versionMismatch++
    if (problems.length > 0) roundTripFailures++
  } catch (error) {
    roundTripFailures++
    console.log(`    长度 ${n} 异常：${error.message}`)
  }
}
record('版本 1–10 容量边界 round-trip（21 组）', roundTripFailures === 0)
record('版本选择与尺寸匹配', versionMismatch === 0)

// ---- 真实信令 URL 与多字节文本 ----
const realistic = [
  'http://192.168.1.100:7480/',
  'https://orangedesk.example.com:7480/#/control?token=abcdef0123456789',
  'ws://127.0.0.1:7480',
]
let realisticFailures = 0
for (const url of realistic) {
  try {
    const grid = encodeQrMatrix(url)
    const decoded = decodeQrMatrix(grid)
    if (decoded.text !== url) realisticFailures++
    if (assertStructure(grid, decoded.version).length > 0) realisticFailures++
  } catch (error) {
    realisticFailures++
    console.log(`    URL 异常：${error.message}`)
  }
}
record('真实信令 URL round-trip', realisticFailures === 0)

const unicode = '橘子远程桌面·信令控制端✓'
let unicodeOk = false
try {
  const grid = encodeQrMatrix(unicode)
  unicodeOk = decodeQrMatrix(grid).text === unicode
} catch {
  unicodeOk = false
}
record('多字节 UTF-8 文本 round-trip', unicodeOk)

// ---- 超长文本必须抛出 QR_TOO_LONG ----
let tooLongOk = false
try {
  encodeQrMatrix(makeString(214))
  tooLongOk = false
} catch (error) {
  tooLongOk = error.message === 'QR_TOO_LONG'
}
record('超出版本 10 容量抛出 QR_TOO_LONG', tooLongOk)

// ---- 空文本（版本 1）----
let emptyOk = false
try {
  const grid = encodeQrMatrix('')
  emptyOk = decodeQrMatrix(grid).text === ''
} catch {
  emptyOk = false
}
record('空文本 round-trip', emptyOk)

const passed = results.filter((item) => item.passed).length
console.log(`\nQR 编码器验证：${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
