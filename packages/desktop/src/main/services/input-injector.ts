import { createRequire } from 'node:module'
import {
  Modifier,
  type InputDesktopStatus,
  type InputEvent,
  type MouseButton,
} from '@orange-desk/shared'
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

export type { InputDesktopStatus }

/** 无驱动时的桌面状态：一律按不可达上报。 */
const UNAVAILABLE_STATUS: InputDesktopStatus = {
  desktop: '',
  desktopError: '',
  canReachInputDesktop: false,
  sasAvailable: null,
}

/**
 * 输入注入入口。优先级：Windows 内置免编译驱动 > robotjs > noop。
 * 任何驱动加载失败都不影响应用启动。
 */
export class InputInjector {
  private adapter: InputAdapter = new NoopInputAdapter()
  private bridge: WindowsInputBridge | null = null
  /** 桥接后台重试用的定时器；应用退出时取消，避免退出后再拉起进程。 */
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  async initialize(): Promise<void> {
    if (process.platform === 'win32') {
      // 桥接启动放后台并重试：多实例同启等负载下 Add-Type 冷编译可能超过单次超时，
      // 阻塞等待会拖慢应用启动；后台重试成功后自动升级为 SendInput 驱动。
      void this.startBridgeWithRetry()
    }
    this.loadRobotJsFallback()
  }

  /** 启动 Windows 输入桥接，失败时最多再重试 2 次（间隔 2 秒）。 */
  private async startBridgeWithRetry(attempt = 1): Promise<void> {
    try {
      const bridge = await WindowsInputBridge.start()
      if (this.disposed) {
        bridge.stop()
        return
      }
      this.bridge = bridge
      // 启动时立刻跟随一次输入桌面：被控端起来后无论是否已锁屏，
      // 注入线程都应当落在系统当前的输入桌面上。
      bridge.syncDesktop()
      this.adapter = new WindowsInputAdapter(bridge)
      console.log('[orangedesk] Windows 内置输入驱动已启用（SendInput，无需编译）')
    } catch (error) {
      if (this.disposed) return
      console.warn(
        '[orangedesk] Windows 输入桥接启动失败：',
        error instanceof Error ? error.message : String(error),
      )
      if (attempt < 3) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null
          void this.startBridgeWithRetry(attempt + 1)
        }, 2_000)
      } else {
        console.warn('[orangedesk] 输入桥接多次启动失败，键鼠注入保持不可用')
      }
    }
  }

  /** 尝试加载 robotjs 作为桥接就绪前的过渡驱动；不可用则维持 noop。 */
  private loadRobotJsFallback(): void {
    try {
      const require = createRequire(import.meta.url)
      const robot = require('robotjs') as RobotJsApi
      if (typeof robot.moveMouse !== 'function') return
      this.adapter = new RobotJsInputAdapter(robot)
      console.log('[orangedesk] 原生输入驱动已启用')
    } catch {
      console.log('[orangedesk] 暂无可用输入驱动，桥接就绪前受控端不执行键鼠操作')
    }
  }

  get isAvailable(): boolean {
    return this.adapter.name !== 'noop'
  }

  get driverName(): string {
    return this.adapter.name
  }

  /** 当前输入桌面状态；无驱动或桌面未知时按不可达上报。 */
  get desktopStatus(): InputDesktopStatus {
    const status = this.bridge?.bridgeStatus
    if (!status) return UNAVAILABLE_STATUS
    return {
      desktop: status.desktop,
      desktopError: status.desktopError,
      canReachInputDesktop: status.desktop !== '' && status.desktopError === '',
      sasAvailable: status.sasAvailable,
    }
  }

  /** 请求立即重新跟随输入桌面（会话建立、解锁恢复后调用）。 */
  refreshDesktop(): void {
    this.bridge?.syncDesktop()
  }

  /** 发送 Ctrl+Alt+Del（登录界面/锁屏/无密码入口），等待桥接回执后才报告成败。 */
  async sendSecureAttentionSequence(): Promise<boolean> {
    if (!this.bridge) return false
    return this.bridge.sendSecureAttentionSequence()
  }

  inject(event: InputEvent): void {
    this.adapter.inject(event)
  }

  /** 应用退出时释放常驻子进程。 */
  dispose(): void {
    this.disposed = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.adapter.dispose?.()
  }
}
