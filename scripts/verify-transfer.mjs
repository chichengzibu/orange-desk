import {
  FILE_CHUNK_SIZE,
  base64ToBytes,
  bytesToBase64,
  chunkCount,
} from '../packages/shared/dist/index.js'

const results = []
function check(name, passed) {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sample(size) {
  const bytes = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 37) % 256
  return bytes
}

const bytes = sample(100_000)
const encoded = bytesToBase64(bytes)
const decoded = base64ToBytes(encoded)
check('base64 编解码往返一致', sameBytes(bytes, decoded))
check('编码长度符合 base64 规则', encoded.length === 4 * Math.ceil(bytes.length / 3))

const empty = base64ToBytes(bytesToBase64(new Uint8Array()))
check('空数据往返一致', empty.length === 0)

check(
  '分片数量计算正确',
  chunkCount(0, FILE_CHUNK_SIZE) === 1 &&
    chunkCount(1, FILE_CHUNK_SIZE) === 1 &&
    chunkCount(FILE_CHUNK_SIZE * 2 + 1, FILE_CHUNK_SIZE) === 3,
)

// 模拟一次跨多个分片的文件传输与接收端重组。
const fileBytes = sample(FILE_CHUNK_SIZE * 2 + 7)
const totalChunks = chunkCount(fileBytes.length, FILE_CHUNK_SIZE)
const chunks = []
for (let index = 0; index < totalChunks; index += 1) {
  const start = index * FILE_CHUNK_SIZE
  const slice = fileBytes.subarray(start, Math.min(start + FILE_CHUNK_SIZE, fileBytes.length))
  chunks.push(bytesToBase64(slice))
}

const assembled = new Uint8Array(fileBytes.length)
let offset = 0
for (const chunk of chunks) {
  const decodedChunk = base64ToBytes(chunk)
  assembled.set(decodedChunk, offset)
  offset += decodedChunk.length
}
check('分片重组后与源文件一致', sameBytes(fileBytes, assembled))

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length === 0 ? 0 : 1
