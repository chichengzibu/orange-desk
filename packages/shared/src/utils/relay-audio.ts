/**
 * 中继音频的纯函数工具：被控端把系统声音降采样为 16kHz mono PCM16
 * 分块发送，控制端解码为 Float32 交给 Web Audio 播放。
 * 与 DOM/Web Audio 解耦，可在 Node 环境直接测试。
 */

/** 中继音频目标采样率（Hz）。16kHz 覆盖语音与一般系统声音，带宽约 256 kbps。 */
export const RELAY_AUDIO_SAMPLE_RATE = 16_000

/** 每块样本数：2048 样本 ≈ 128ms，约 7.8 块/秒，避开信令限流预算。 */
export const RELAY_AUDIO_BLOCK_SAMPLES = 2048

/** 线性抽取降采样（支持整数比与任意比，如 48k→16k）。 */
export function downsampleFloat32(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || input.length === 0) return input
  const ratio = fromRate / toRate
  const outputLength = Math.max(1, Math.floor(input.length / ratio))
  const output = new Float32Array(outputLength)
  if (ratio >= 1) {
    // 降采样：线性插值取样，避免整比之外的锯齿。
    for (let i = 0; i < outputLength; i += 1) {
      const position = i * ratio
      const lower = Math.floor(position)
      const upper = Math.min(input.length - 1, lower + 1)
      const fraction = position - lower
      output[i] = (input[lower] ?? 0) * (1 - fraction) + (input[upper] ?? 0) * fraction
    }
  } else {
    // 升采样：线性插值。
    for (let i = 0; i < outputLength; i += 1) {
      const position = i * ratio
      const lower = Math.floor(position)
      const upper = Math.min(input.length - 1, lower + 1)
      const fraction = position - lower
      output[i] = (input[lower] ?? 0) * (1 - fraction) + (input[upper] ?? 0) * fraction
    }
  }
  return output
}

/** Float32 [-1,1] 样本转 PCM16 little-endian 的 base64。 */
export function float32ToPcm16Base64(samples: Float32Array): string {
  const buffer = new ArrayBuffer(samples.length * 2)
  const view = new DataView(buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(i * 2, Math.round(clamped * 32767), true)
  }
  return bytesToBase64View(new Uint8Array(buffer))
}

/** PCM16 little-endian base64 转 Float32 [-1,1] 样本。 */
export function pcm16Base64ToFloat32(data: string): Float32Array {
  const bytes = base64ToBytesView(data)
  const sampleCount = Math.floor(bytes.length / 2)
  const output = new Float32Array(sampleCount)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < sampleCount; i += 1) {
    output[i] = view.getInt16(i * 2, true) / 32768
  }
  return output
}

function bytesToBase64View(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64ToBytesView(value: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(value, 'base64'))
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}
