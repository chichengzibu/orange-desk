/**
 * 中继帧差检测（纯函数，可在 Node 直接测试）：
 * 把画面按网格分块，对每块做定点采样比较，判断画面是否发生足以
 * 需要重新编码发送的变化。用于静态画面暂停发送、降低中继带宽。
 */

/** 网格分块边长（像素）。 */
export const FRAME_DIFF_BLOCK_SIZE = 64

/** 每块采样步长（字节，RGBA 下步长 64 = 每 16 像素取 1 个采样点）。 */
export const FRAME_DIFF_SAMPLE_STRIDE = 64

/**
 * 单块"变化"判定阈值：采样点绝对差之和超过该值视为块变化。
 * 采集链路存在 ±1 LSB 噪声，255 个采样点 × 单点噪声 2 内均视为静态；
 * 真实内容变化（文字、光标、视频帧）远超该阈值。
 */
export const FRAME_DIFF_BLOCK_THRESHOLD = 512

/**
 * 比较两帧 RGBA 数据（stride = width*4）：任一网格块变化即返回 true。
 * 两帧尺寸必须一致；不一致直接视为变化。
 */
export function frameHasChanged(
  previous: Uint8ClampedArray,
  current: Uint8ClampedArray,
  width: number,
  height: number,
): boolean {
  if (previous.length !== current.length) return true
  const stride = width * 4
  const blocksX = Math.max(1, Math.ceil(width / FRAME_DIFF_BLOCK_SIZE))
  const blocksY = Math.max(1, Math.ceil(height / FRAME_DIFF_BLOCK_SIZE))

  for (let by = 0; by < blocksY; by += 1) {
    const yStart = by * FRAME_DIFF_BLOCK_SIZE
    const yEnd = Math.min(height, yStart + FRAME_DIFF_BLOCK_SIZE)
    for (let bx = 0; bx < blocksX; bx += 1) {
      const xStart = bx * FRAME_DIFF_BLOCK_SIZE * 4
      const xEnd = Math.min(width * 4, xStart + FRAME_DIFF_BLOCK_SIZE * 4)
      let diff = 0
      for (let y = yStart; y < yEnd; y += 1) {
        const row = y * stride
        for (let x = xStart; x < xEnd; x += FRAME_DIFF_SAMPLE_STRIDE) {
          const index = row + x
          diff +=
            Math.abs((previous[index] ?? 0) - (current[index] ?? 0)) +
            Math.abs((previous[index + 1] ?? 0) - (current[index + 1] ?? 0)) +
            Math.abs((previous[index + 2] ?? 0) - (current[index + 2] ?? 0))
          // 提前退出：块已明显变化，无需继续采样。
          if (diff > FRAME_DIFF_BLOCK_THRESHOLD * 4) break
        }
        if (diff > FRAME_DIFF_BLOCK_THRESHOLD * 4) break
      }
      if (diff > FRAME_DIFF_BLOCK_THRESHOLD) return true
    }
  }
  return false
}
