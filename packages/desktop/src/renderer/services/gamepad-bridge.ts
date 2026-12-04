import type { InputEvent, MouseButton } from '@orange-desk/shared'

/** 手柄动作：翻译成已有的键鼠输入事件，被控端无需理解手柄协议。 */
export type GamepadAction =
  | { type: 'key'; key: string; code: string }
  | { type: 'mouse-button'; button: MouseButton }
  | { type: 'mouse-look' }
  | { type: 'none' }

export interface GamepadMapping {
  enabled: boolean
  buttons: Record<number, GamepadAction>
  /** 左摇杆轴映射到方向键，右摇杆轴映射到鼠标移动。 */
  leftStickAsArrows: boolean
  rightStickAsMouse: boolean
}

const key = (name: string, code = `Key${name.toUpperCase()}`): GamepadAction => ({
  type: 'key',
  key: name,
  code,
})
const arrow = (name: string): GamepadAction => ({
  type: 'key',
  key: name === 'up' ? 'arrowup' : name === 'down' ? 'arrowdown' : name === 'left' ? 'arrowleft' : 'arrowright',
  code: `Arrow${name.charAt(0).toUpperCase()}${name.slice(1)}`,
})

/** Xbox / 通用手柄默认布局。 */
export const DEFAULT_GAMEPAD_MAPPING: GamepadMapping = {
  enabled: false,
  buttons: {
    0: key('space', 'Space'),
    1: { type: 'none' },
    2: key('r'),
    3: key('t'),
    4: key('q'),
    5: key('e'),
    6: { type: 'mouse-button', button: 'left' },
    7: { type: 'mouse-button', button: 'right' },
    8: key('m'),
    9: { type: 'none' },
    12: arrow('up'),
    13: arrow('down'),
    14: arrow('left'),
    15: arrow('right'),
  },
  leftStickAsArrows: true,
  rightStickAsMouse: true,
}

const STICK_DEADZONE = 0.45
const LOOK_SPEED = 18

export interface GamepadBridgeOptions {
  mapping: GamepadMapping
  emit(event: InputEvent): void
  getScreenSize(): { width: number; height: number }
}

/** 轮询系统手柄并把按键/摇杆翻译成远端可执行的键鼠事件。 */
export class GamepadBridge {
  private timer: number | null = null
  private readonly buttonStates = new Map<number, boolean>()
  private readonly axisStates = new Map<string, boolean>()
  private mouseX = 0.5
  private mouseY = 0.5
  private initialized = false

  constructor(private readonly options: GamepadBridgeOptions) {}

  start(): void {
    if (this.timer !== null || !this.options.mapping.enabled) return
    this.buttonStates.clear()
    this.axisStates.clear()
    this.initialized = false
    this.timer = window.setInterval(() => this.poll(), 16)
  }

  stop(): void {
    if (this.timer !== null) window.clearInterval(this.timer)
    this.timer = null
    this.buttonStates.clear()
    this.axisStates.clear()
  }

  private poll(): void {
    const pads = navigator.getGamepads?.() ?? []
    const pad = Array.from(pads).find((item): item is Gamepad => Boolean(item))
    if (!pad) return

    pad.buttons.forEach((button, index) => {
      const pressed = button.pressed || button.value > 0.5
      const previous = this.buttonStates.get(index) ?? false
      if (pressed === previous) return
      this.buttonStates.set(index, pressed)
      if (!this.initialized) return
      const action = this.options.mapping.buttons[index]
      if (!action) return
      this.emitAction(action, pressed)
    })

    if (pad.axes.length >= 4) {
      if (this.options.mapping.leftStickAsArrows) {
        this.handleStick(pad.axes[0] ?? 0, 0, 'left', 'right')
        this.handleStick(pad.axes[1] ?? 0, 1, 'up', 'down')
      }
      if (this.options.mapping.rightStickAsMouse) {
        this.handleLook(pad.axes[2] ?? 0, pad.axes[3] ?? 0)
      }
    }
    this.initialized = true
  }

  private handleStick(value: number, axisIndex: number, negative: string, positive: string): void {
    const negativeKey = `axis-${axisIndex}-${negative}`
    const positiveKey = `axis-${axisIndex}-${positive}`
    const negativeAction = arrow(negative)
    const positiveAction = arrow(positive)
    if (value < -STICK_DEADZONE) {
      if (!this.axisStates.get(negativeKey)) {
        this.axisStates.set(negativeKey, true)
        this.emitAction(negativeAction, true)
      }
      if (this.axisStates.get(positiveKey)) {
        this.axisStates.set(positiveKey, false)
        this.emitAction(positiveAction, false)
      }
    } else if (value > STICK_DEADZONE) {
      if (!this.axisStates.get(positiveKey)) {
        this.axisStates.set(positiveKey, true)
        this.emitAction(positiveAction, true)
      }
      if (this.axisStates.get(negativeKey)) {
        this.axisStates.set(negativeKey, false)
        this.emitAction(negativeAction, false)
      }
    } else {
      for (const [key, action] of [
        [negativeKey, negativeAction],
        [positiveKey, positiveAction],
      ] as const) {
        if (this.axisStates.get(key)) {
          this.axisStates.set(key, false)
          this.emitAction(action, false)
        }
      }
    }
  }

  private handleLook(axisX: number, axisY: number): void {
    const dx = Math.abs(axisX) > STICK_DEADZONE ? axisX * LOOK_SPEED : 0
    const dy = Math.abs(axisY) > STICK_DEADZONE ? axisY * LOOK_SPEED : 0
    if (dx === 0 && dy === 0) return
    const { width, height } = this.options.getScreenSize()
    this.mouseX = Math.max(0, Math.min(1, this.mouseX + dx / Math.max(1, width)))
    this.mouseY = Math.max(0, Math.min(1, this.mouseY + dy / Math.max(1, height)))
    this.options.emit({
      type: 'mouse-move',
      x: Math.round(this.mouseX * width),
      y: Math.round(this.mouseY * height),
      screenWidth: width,
      screenHeight: height,
    })
  }

  private emitAction(action: GamepadAction, pressed: boolean): void {
    if (action.type === 'key') {
      this.options.emit({
        type: pressed ? 'key-down' : 'key-up',
        key: action.key,
        code: action.code,
        modifiers: 0,
      })
    } else if (action.type === 'mouse-button' && pressed) {
      this.options.emit({
        type: 'mouse-down',
        button: action.button,
        x: Math.round(this.mouseX),
        y: Math.round(this.mouseY),
        screenWidth: 1,
        screenHeight: 1,
      })
      this.options.emit({
        type: 'mouse-up',
        button: action.button,
        x: Math.round(this.mouseX),
        y: Math.round(this.mouseY),
        screenWidth: 1,
        screenHeight: 1,
      })
    }
  }
}
