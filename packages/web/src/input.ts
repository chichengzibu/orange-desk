import type { InputEvent, MouseButton } from '@orange-desk/shared'

/** 画面元素（P2P 视频或中继 JPEG）当前呈现的物理像素尺寸。 */
export function screenSizeOf(element: HTMLVideoElement | HTMLImageElement): {
  screenWidth: number
  screenHeight: number
} {
  const rect = element.getBoundingClientRect()
  let screenWidth = Math.round(rect.width)
  let screenHeight = Math.round(rect.height)
  if (element instanceof HTMLVideoElement) {
    screenWidth = element.videoWidth || screenWidth
    screenHeight = element.videoHeight || screenHeight
  } else if (element instanceof HTMLImageElement) {
    screenWidth = element.naturalWidth || screenWidth
    screenHeight = element.naturalHeight || screenHeight
  }
  return { screenWidth, screenHeight }
}

/** 把浏览器视口坐标换算为远端画面像素坐标（与桌面端控制算法一致）。 */
export function pointerPosition(
  event: { clientX: number; clientY: number },
  element: HTMLVideoElement | HTMLImageElement,
): { x: number; y: number; screenWidth: number; screenHeight: number } {
  const rect = element.getBoundingClientRect()
  const { screenWidth, screenHeight } = screenSizeOf(element)
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0, screenWidth, screenHeight }
  }
  return {
    x: Math.round(((event.clientX - rect.left) / rect.width) * screenWidth),
    y: Math.round(((event.clientY - rect.top) / rect.height) * screenHeight),
    screenWidth,
    screenHeight,
  }
}

export function mouseButtonOf(button: number): MouseButton {
  if (button === 2) return 'right'
  if (button === 1) return 'middle'
  return 'left'
}

/** Shift=1, Ctrl=2, Alt=4, Meta=8，与共享协议 Modifier 一致。 */
export function modifierMaskOf(event: KeyboardEvent): number {
  return (
    (event.shiftKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.altKey ? 4 : 0) |
    (event.metaKey ? 8 : 0)
  )
}

export function keyEventOf(event: KeyboardEvent, type: 'key-down' | 'key-up'): InputEvent {
  return {
    type,
    key: event.key,
    code: event.code,
    modifiers: modifierMaskOf(event),
  }
}

/**
 * 触屏轻点判定：按下与抬起的位移小于阈值、时长短视为点击。
 * 拖动超过阈值时按「按住拖动」处理，由 pointer 序列自然表达。
 */
export interface TapState {
  x: number
  y: number
  at: number
}

export const TAP_MOVE_THRESHOLD = 12
export const TAP_DURATION_MS = 350

export function isTap(start: TapState, end: TapState): boolean {
  const moved = Math.hypot(end.x - start.x, end.y - start.y)
  return moved <= TAP_MOVE_THRESHOLD && end.at - start.at <= TAP_DURATION_MS
}
