/**
 * 零依赖二维码编码器（字节模式、纠错等级 M、版本 1–10）。
 *
 * 设备页把信令服务 URL 渲染成手机可扫的二维码，扫码即打开信令服务托管的网页控制端。
 * 只输出布尔矩阵（true = 深色模块），渲染（canvas）由调用方负责。
 *
 * 算法规格与自验证（独立解码器 + RS 整除校验 + 结构断言）见 scripts/verify-qr.mjs。
 */

// ---------------------------------------------------------------------------
// GF(256) 算术（本原多项式 0x11D，生成元 2）
// ---------------------------------------------------------------------------

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

/** Reed-Solomon 生成多项式（降幂在前，gen[0]=1 为 x^n 系数），根为 α^0..α^(degree-1)。 */
function rsGenerator(degree: number): number[] {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = Array.from({ length: poly.length + 1 }, () => 0)
    for (let j = 0; j < poly.length; j++) {
      const p = poly[j]!
      next[j] = next[j]! ^ p
      next[j + 1] = next[j + 1]! ^ gfMul(p, GF_EXP[i]!)
    }
    poly = next
  }
  return poly
}

/** 移位寄存器长除：返回 data 多项式 × x^degree 除以生成多项式的余式（即纠错码字）。 */
function rsRemainder(data: number[], gen: number[]): number[] {
  const n = gen.length - 1
  const remainder = Array.from({ length: n }, () => 0)
  for (const byte of data) {
    const factor = byte ^ remainder[0]!
    remainder.copyWithin(0, 1)
    remainder[n - 1] = 0
    if (factor !== 0) {
      for (let j = 1; j <= n; j++) {
        remainder[j - 1] = remainder[j - 1]! ^ gfMul(gen[j]!, factor)
      }
    }
  }
  return remainder
}

// ---------------------------------------------------------------------------
// 版本与容量表（纠错等级 M）
// ---------------------------------------------------------------------------

interface QrVersionSpec {
  version: number
  totalCodewords: number
  dataCodewords: number
  ecPerBlock: number
  /** 块结构（前组块先）：数据码字逐列交织，纠错码字逐列交织。 */
  groups: Array<{ count: number; data: number }>
  /** 校正图形中心坐标 */
  alignment: number[]
  /** 剩余位（模块填充 0） */
  remainderBits: number
}

const VERSION_SPECS: QrVersionSpec[] = [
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

/** 字节模式容量（字节）：floor((数据码字 × 8 − 头部位) / 8)，v1–9 头部位 12、v10 为 20。 */
function capacityBytes(spec: QrVersionSpec): number {
  const headerBits = spec.version < 10 ? 12 : 20
  return Math.floor((spec.dataCodewords * 8 - headerBits) / 8)
}

// ---------------------------------------------------------------------------
// 数据编码
// ---------------------------------------------------------------------------

function buildDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): number[] {
  const bits: number[] = []
  const pushBits = (value: number, count: number): void => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  pushBits(0b0100, 4) // 字节模式
  pushBits(bytes.length, spec.version < 10 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)
  const totalDataBits = spec.dataCodewords * 8
  const terminator = Math.min(4, totalDataBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const codewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]!
    codewords.push(byte)
  }
  const pad = [0xec, 0x11]
  let padIndex = 0
  while (codewords.length < spec.dataCodewords) {
    codewords.push(pad[padIndex % 2]!)
    padIndex++
  }
  return codewords
}

function buildFinalCodewords(dataCodewords: number[], spec: QrVersionSpec): number[] {
  const gen = rsGenerator(spec.ecPerBlock)
  const blocks: number[][] = []
  let offset = 0
  for (const group of spec.groups) {
    for (let i = 0; i < group.count; i++) {
      blocks.push(dataCodewords.slice(offset, offset + group.data))
      offset += group.data
    }
  }
  const ecBlocks = blocks.map((block) => rsRemainder(block, gen))
  const result: number[] = []
  const maxDataLength = Math.max(...blocks.map((b) => b.length))
  for (let i = 0; i < maxDataLength; i++) {
    for (const block of blocks) {
      if (i < block.length) result.push(block[i]!)
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ecBlock of ecBlocks) {
      result.push(ecBlock[i]!)
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// 矩阵构建
// ---------------------------------------------------------------------------

function emptyMatrix(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array.from({ length: size }, () => false))
}

function placeFinder(grid: boolean[][], reserved: boolean[][], row: number, col: number): void {
  const size = grid.length
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = row + r
      const cc = col + c
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue
      const isDark =
        (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
        (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
        (r >= 2 && r <= 4 && c >= 2 && c <= 4)
      grid[rr]![cc] = isDark
      reserved[rr]![cc] = true
    }
  }
}

function placeTiming(grid: boolean[][], reserved: boolean[][]): void {
  const size = grid.length
  for (let i = 8; i <= size - 9; i++) {
    if (!reserved[6]![i]) {
      grid[6]![i] = i % 2 === 0
      reserved[6]![i] = true
    }
    if (!reserved[i]![6]) {
      grid[i]![6] = i % 2 === 0
      reserved[i]![6] = true
    }
  }
}

function placeAlignments(grid: boolean[][], reserved: boolean[][], alignment: number[]): void {
  const size = grid.length
  const last = size - 7
  for (const row of alignment) {
    for (const col of alignment) {
      if ((row === 6 && col === 6) || (row === 6 && col === last) || (row === last && col === 6)) continue
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          grid[row + r]![col + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1
          reserved[row + r]![col + c] = true
        }
      }
    }
  }
}

function reserveFormatAreas(reserved: boolean[][], size: number): void {
  // 副本 A（左上）：第 8 列行 0-5、7、8；第 8 行行内列 0-5、7、8（列 6 / 行 6 为时序图形）。
  for (let i = 0; i <= 5; i++) {
    reserved[i]![8] = true
    reserved[8]![i] = true
  }
  reserved[7]![8] = true
  reserved[8]![7] = true
  reserved[8]![8] = true
  // 副本 B：第 8 行列 size-8..size-1；第 8 列行 size-7..size-1。
  for (let i = 0; i < 8; i++) {
    reserved[8]![size - 1 - i] = true
  }
  for (let i = 0; i < 7; i++) {
    reserved[size - 7 + i]![8] = true
  }
}

function reserveVersionAreas(reserved: boolean[][], size: number, version: number): void {
  if (version < 7) return
  for (let i = 0; i < 18; i++) {
    const row = Math.floor(i / 3)
    const col = size - 11 + (i % 3)
    reserved[row]![col] = true
    reserved[col]![row] = true
  }
}

function writeVersionInfo(grid: boolean[][], size: number, version: number): void {
  if (version < 7) return
  let value = version << 12
  for (let shift = 17; shift >= 12; shift--) {
    if ((value >>> shift) & 1) value ^= 0x1f25 << (shift - 12)
  }
  const bits = (version << 12) | value
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1
    const row = Math.floor(i / 3)
    const col = size - 11 + (i % 3)
    grid[row]![col] = dark
    grid[col]![row] = dark
  }
}

function placeData(grid: boolean[][], reserved: boolean[][], codewords: number[], size: number): void {
  const totalBits = codewords.length * 8
  let bitIndex = 0
  let upward = true
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1 // 跳过中央垂直时序列，避免列重叠
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j++) {
        const c = col - j
        if (reserved[row]![c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1
        }
        grid[row]![c] = dark
        bitIndex++
      }
    }
    upward = !upward
  }
}

// ---------------------------------------------------------------------------
// 掩码与罚分
// ---------------------------------------------------------------------------

function maskCondition(mask: number, i: number, j: number): boolean {
  switch (mask) {
    case 0:
      return (i + j) % 2 === 0
    case 1:
      return i % 2 === 0
    case 2:
      return j % 3 === 0
    case 3:
      return (i + j) % 3 === 0
    case 4:
      return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0
    case 5:
      return (i * j) % 2 + (i * j) % 3 === 0
    case 6:
      return ((i * j) % 2 + (i * j) % 3) % 2 === 0
    case 7:
      return ((i * j) % 3 + (i + j) % 2) % 2 === 0
    default:
      return false
  }
}

function applyMask(grid: boolean[][], reserved: boolean[][], mask: number): void {
  const size = grid.length
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (reserved[row]![col]) continue
      if (maskCondition(mask, row, col)) {
        grid[row]![col] = !grid[row]![col]
      }
    }
  }
}

function computePenalty(grid: boolean[][], size: number): number {
  let penalty = 0
  // 规则 1：行 / 列同色连续（run==5 加 3，之后每加 1 加 1）。
  for (let row = 0; row < size; row++) {
    let runColor = grid[row]![0]!
    let runLength = 1
    for (let col = 1; col < size; col++) {
      if (grid[row]![col] === runColor) {
        runLength++
      } else {
        if (runLength >= 5) penalty += runLength - 2
        runColor = grid[row]![col]!
        runLength = 1
      }
    }
    if (runLength >= 5) penalty += runLength - 2
  }
  for (let col = 0; col < size; col++) {
    let runColor = grid[0]![col]!
    let runLength = 1
    for (let row = 1; row < size; row++) {
      if (grid[row]![col] === runColor) {
        runLength++
      } else {
        if (runLength >= 5) penalty += runLength - 2
        runColor = grid[row]![col]!
        runLength = 1
      }
    }
    if (runLength >= 5) penalty += runLength - 2
  }
  // 规则 2：2×2 同色块，每处加 3。
  for (let row = 0; row < size - 1; row++) {
    for (let col = 0; col < size - 1; col++) {
      const color = grid[row]![col]!
      if (
        color === grid[row]![col + 1] &&
        color === grid[row + 1]![col] &&
        color === grid[row + 1]![col + 1]
      ) {
        penalty += 3
      }
    }
  }
  // 规则 3：疑似寻像图形（11 模块），行与列、正形与反形都检查，每处加 40。
  const patternA = [true, false, true, true, true, false, true, false, false, false, false]
  const patternB = [false, false, false, false, true, false, true, true, true, false, true]
  for (let row = 0; row < size; row++) {
    for (let col = 0; col <= size - 11; col++) {
      let matchA = true
      let matchB = true
      for (let k = 0; k < 11; k++) {
        if (grid[row]![col + k] !== patternA[k]) matchA = false
        if (grid[row]![col + k] !== patternB[k]) matchB = false
      }
      if (matchA) penalty += 40
      if (matchB) penalty += 40
    }
  }
  for (let col = 0; col < size; col++) {
    for (let row = 0; row <= size - 11; row++) {
      let matchA = true
      let matchB = true
      for (let k = 0; k < 11; k++) {
        if (grid[row + k]![col] !== patternA[k]) matchA = false
        if (grid[row + k]![col] !== patternB[k]) matchB = false
      }
      if (matchA) penalty += 40
      if (matchB) penalty += 40
    }
  }
  // 规则 4：深色比例偏离 50%。
  let darkCount = 0
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (grid[row]![col]) darkCount++
    }
  }
  const percent = (darkCount * 100) / (size * size)
  penalty += Math.floor(Math.abs(percent - 50) / 5) * 10
  return penalty
}

function writeFormatInfo(grid: boolean[][], size: number, mask: number): void {
  // 纠错等级 M 的等级指示位为 00，故 data = mask（5 位：00 + 3 位掩码）。
  const data = mask
  let value = data << 10
  for (let shift = 14; shift >= 10; shift--) {
    if ((value >>> shift) & 1) value ^= 0x537 << (shift - 10)
  }
  const bits = ((data << 10) | value) ^ 0x5412
  for (let i = 0; i < 15; i++) {
    const dark = ((bits >>> i) & 1) === 1
    let vRow: number
    if (i < 6) vRow = i
    else if (i < 8) vRow = i + 1
    else vRow = size - 15 + i
    grid[vRow]![8] = dark
    let hCol: number
    if (i < 8) hCol = size - 1 - i
    else if (i === 8) hCol = 7
    else hCol = 14 - i
    grid[8]![hCol] = dark
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/**
 * 把文本编码为 QR 布尔矩阵（true = 深色模块）。文本超出版本 10 容量时抛出 QR_TOO_LONG。
 */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  let spec: QrVersionSpec | null = null
  for (const candidate of VERSION_SPECS) {
    if (bytes.length <= capacityBytes(candidate)) {
      spec = candidate
      break
    }
  }
  if (!spec) throw new Error('QR_TOO_LONG')

  const size = spec.version * 4 + 17
  const dataCodewords = buildDataCodewords(bytes, spec)
  const codewords = buildFinalCodewords(dataCodewords, spec)

  const grid = emptyMatrix(size)
  const reserved = emptyMatrix(size)
  placeFinder(grid, reserved, 0, 0)
  placeFinder(grid, reserved, 0, size - 7)
  placeFinder(grid, reserved, size - 7, 0)
  placeTiming(grid, reserved)
  placeAlignments(grid, reserved, spec.alignment)
  reserveFormatAreas(reserved, size)
  reserveVersionAreas(reserved, size, spec.version)
  grid[size - 8]![8] = true // 恒暗模块
  reserved[size - 8]![8] = true
  writeVersionInfo(grid, size, spec.version)
  placeData(grid, reserved, codewords, size)

  let best: boolean[][] | null = null
  let bestPenalty = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask++) {
    const candidate = grid.map((row) => row.slice())
    applyMask(candidate, reserved, mask)
    writeFormatInfo(candidate, size, mask)
    const penalty = computePenalty(candidate, size)
    if (penalty < bestPenalty) {
      bestPenalty = penalty
      best = candidate
    }
  }
  if (!best) throw new Error('QR_NO_MASK')
  return best
}
