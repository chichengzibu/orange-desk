import type { InputEvent } from '@orange-desk/shared'
import type { DisplayBounds } from '../../preload/index'

/**
 * 把相对画面坐标换算到所选显示器的虚拟桌面绝对坐标。
 * 负坐标副屏（位于主屏左侧/上方）依赖这里的偏移补偿。
 */
export function toAbsoluteInput(event: InputEvent, bounds: DisplayBounds | null): InputEvent {
  if (!bounds || !('x' in event) || !('y' in event)) return event
  const sourceWidth = 'screenWidth' in event ? Math.max(1, event.screenWidth) : bounds.width
  const sourceHeight = 'screenHeight' in event ? Math.max(1, event.screenHeight) : bounds.height
  // 控制端已直接下发物理屏坐标（源尺寸不小于目标屏）时不再换算，避免二次缩放。
  if (sourceWidth >= bounds.width || sourceHeight >= bounds.height) return event
  const x = Math.round(
    bounds.x + (Math.max(0, Math.min(sourceWidth, event.x)) * bounds.width) / sourceWidth,
  )
  const y = Math.round(
    bounds.y + (Math.max(0, Math.min(sourceHeight, event.y)) * bounds.height) / sourceHeight,
  )
  if ('screenWidth' in event && 'screenHeight' in event) {
    return { ...event, x, y, screenWidth: bounds.width, screenHeight: bounds.height }
  }
  return { ...event, x, y }
}
