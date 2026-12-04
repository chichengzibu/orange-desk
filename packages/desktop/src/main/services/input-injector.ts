import { createRequire } from 'node:module'
import { Modifier, type InputEvent, type MouseButton } from '@orange-desk/shared'
import { WindowsInputBridge, toBridgeCommand } from './windows-input-bridge.js'

interface RobotJsApi {
  moveMouse(x: number, y: number): void
  moveMouseRelative(x: number, y: number): void
  mouseDown(button: MouseButton): void
  mouseUp(button: MouseButton): void
  scrollWheel(amount: number): void
  keyDown(key: string, modifiers?: string[]): void
  keyUp(key: string, modifiers?: string[]): void
  typeText(text: string): void
}

interface InputAdapter {
  readonly name: string
  inject(event: InputEvent): void
  dispose?(): void
}

/** 无可用驱动时的安全降级：只丢弃事件，不执行任何输入。 */
class NoopInputAdapter implements InputAdapter {
  readonly name = 'noop'
  inject(): void {}
}

const SPECIAL_KEYS: Record<string, string> = {
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
  escape: 'esc',
  ' ': 'space',
}

function normalizeKey(key: string): string {
  const lower = key.toLowerCase()
  if (SPECIAL_KEYS[lower]) return SPECIAL_KEYS[lower] as string
  if (/^[a-z0-9]$/.test(lower)) return lower
  if (/^f\d{1,2}$/.test(lower)) return lower
  return lower
}

function toModifiers(mask: number): string[] {
  const modifiers: string[] = []
  if (mask & Modifier.Shift) modifiers.push('shift')
  if (mask & Modifier.Ctrl) modifiers.push('control')
  if (mask & Modifier.Alt) modifiers.push('alt')
  if (mask & Modifier.Meta) modifiers.push('command')
  return modifiers
}

/** 基于 robotjs 的原生输入适配器，作为可选增强能力加载。 */
class RobotJsInputAdapter implements InputAdapter {
  readonly name = 'robotjs'

  constructor(private readonly robot: RobotJsApi) {}

  inject(event: InputEvent): void {
    switch (event.type) {
      case 'mouse-move':
        this.robot.moveMouse(event.x, event.y)
        break
      case 'mouse-move-relative':
        this.robot.moveMouseRelative(event.deltaX, event.deltaY)
        break
      case 'mouse-down':
        this.robot.mouseDown(event.button)
        break
      case 'mouse-up':
        this.robot.mouseUp(event.button)
        break
      case 'mouse-wheel':
        this.robot.scrollWheel(event.deltaY < 0 ? 1 : -1)
        break
      case 'key-down':
        this.robot.keyDown(normalizeKey(event.key), toModifiers(event.modifiers))
        break
      case 'key-up':
        this.robot.keyUp(normalizeKey(event.key), toModifiers(event.modifiers))
        break
      case 'text':
        this.robot.typeText(event.text)
        break
    }
  }
}

/** Windows 内置适配器：常驻 PowerShell 进程调用 user32 SendInput 等价 API。 */
class WindowsInputAdapter implements InputAdapter {
  readonly name = 'windows-sendinput'
  private lastMoveAt = 0
  /** 默认 8ms（125Hz），可通过环境变量按设备性能调整。 */
  private readonly moveThrottleMs = Math.max(
    0,
    Number(process.env.ORANGE_INPUT_THROTTLE_MS ?? 8) || 8,
  )

  constructor(private readonly bridge: WindowsInputBridge) {}

  inject(event: InputEvent): void {
    // 仅对高频 mousemove（绝对与相对）做轻量节流；按键与点击永不被丢弃。
    if ((event.type === 'mouse-move' || event.type === 'mouse-move-relative') && this.moveThrottleMs > 0) {
      const now = Date.now()
      if (now - this.lastMoveAt < this.moveThrottleMs) return
      this.lastMoveAt = now
    }
    const command = toBridgeCommand(event)
    if (command) this.bridge.send(command)
  }

  dispose(): void {
    this.bridge.stop()
  }
}

/**
 * 输入注入入口。优先级：Windows 内置免编译驱动 > robotjs > noop。
 * 任何驱动加载失败都不影响应用启动。
 */
export class InputInjector {
  private adapter: InputAdapter = new NoopInputAdapter()

  async initialize(): Promise<void> {
    if (process.platform === 'win32') {
      try {
        const bridge = await WindowsInputBridge.start()
        this.adapter = new WindowsInputAdapter(bridge)
        console.log('[orangedesk] Windows 内置输入驱动已启用（SendInput，无需编译）')
        return
      } catch (error) {
        console.warn(
          '[orangedesk] Windows 输入桥接不可用：',
          error instanceof Error ? error.message : String(error),
        )
      }
    }

    try {
      const require = createRequire(import.meta.url)
      const robot = require('robotjs') as RobotJsApi
      if (typeof robot.moveMouse !== 'function') return
      this.adapter = new RobotJsInputAdapter(robot)
      console.log('[orangedesk] 原生输入驱动已启用')
    } catch {
      console.log('[orangedesk] 未检测到原生输入驱动，受控端将不执行键鼠操作')
    }
  }

  get isAvailable(): boolean {
    return this.adapter.name !== 'noop'
  }

  get driverName(): string {
    return this.adapter.name
  }

  inject(event: InputEvent): void {
    this.adapter.inject(event)
  }

  /** 应用退出时释放常驻子进程。 */
  dispose(): void {
    this.adapter.dispose?.()
  }
}
