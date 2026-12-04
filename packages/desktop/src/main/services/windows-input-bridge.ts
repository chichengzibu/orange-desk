import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Modifier, type InputEvent } from '@orange-desk/shared'

/** 虚拟键码常量（Windows user32）。 */
export const VK = {
  Shift: 0x10,
  Ctrl: 0x11,
  Alt: 0x12,
  Win: 0x5b,
  Enter: 0x0d,
  Tab: 0x09,
  Escape: 0x1b,
  Backspace: 0x08,
  Space: 0x20,
  ArrowUp: 0x26,
  ArrowDown: 0x28,
  ArrowLeft: 0x25,
  ArrowRight: 0x27,
  Delete: 0x2e,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
  Insert: 0x2d,
  CapsLock: 0x14,
} as const

const NAMED_KEYS: Record<string, number> = {
  enter: VK.Enter,
  tab: VK.Tab,
  escape: VK.Escape,
  esc: VK.Escape,
  backspace: VK.Backspace,
  ' ': VK.Space,
  space: VK.Space,
  spacebar: VK.Space,
  shift: VK.Shift,
  control: VK.Ctrl,
  ctrl: VK.Ctrl,
  alt: VK.Alt,
  meta: VK.Win,
  os: VK.Win,
  win: VK.Win,
  arrowup: VK.ArrowUp,
  arrowdown: VK.ArrowDown,
  arrowleft: VK.ArrowLeft,
  arrowright: VK.ArrowRight,
  delete: VK.Delete,
  del: VK.Delete,
  home: VK.Home,
  end: VK.End,
  pageup: VK.PageUp,
  pagedown: VK.PageDown,
  insert: VK.Insert,
  capslock: VK.CapsLock,
  '`': 0xc0,
  '-': 0xbd,
  '=': 0xbb,
  '[': 0xdb,
  ']': 0xdd,
  '\\': 0xdc,
  ';': 0xba,
  "'": 0xde,
  ',': 0xbc,
  '.': 0xbe,
  '/': 0xbf,
}

/** 将浏览器键名/代码映射为 Windows 虚拟键码；无法映射时返回 null。 */
export function resolveVirtualKey(key: string, code = ''): number | null {
  const lower = key.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, lower)) {
    return NAMED_KEYS[lower] as number
  }
  if (/^f([1-9]|1[0-2])$/.test(lower)) return 0x70 + Number(lower.slice(1)) - 1
  if (/^[a-z]$/.test(lower)) return 0x41 + lower.charCodeAt(0) - 97
  if (/^[0-9]$/.test(lower)) return 0x30 + Number(lower)

  const fromCode = code.match(/^(?:Key([A-Z])|Digit([0-9])|Numpad([0-9]))$/)
  if (fromCode) {
    if (fromCode[1]) return 0x41 + fromCode[1].charCodeAt(0) - 65
    if (fromCode[2]) return 0x30 + Number(fromCode[2])
    if (fromCode[3]) return 0x60 + Number(fromCode[3])
  }
  return null
}

/** 将修饰键位掩码转为需要按下的虚拟键码列表。 */
export function toModifierKeys(mask: number): number[] {
  const keys: number[] = []
  if (mask & Modifier.Shift) keys.push(VK.Shift)
  if (mask & Modifier.Ctrl) keys.push(VK.Ctrl)
  if (mask & Modifier.Alt) keys.push(VK.Alt)
  if (mask & Modifier.Meta) keys.push(VK.Win)
  return keys
}

/** 桥接命令，逐行 JSON 写入 PowerShell 进程 stdin。 */
export type BridgeCommand =
  | { t: 'move'; x: number; y: number }
  | { t: 'relmove'; dx: number; dy: number }
  | { t: 'down'; b: string }
  | { t: 'up'; b: string }
  | { t: 'wheel'; d: number }
  | { t: 'keydown'; vk: number; mods: number[] }
  | { t: 'keyup'; vk: number; mods: number[] }
  | { t: 'text'; s: string }

/** 把输入事件转换为桥接命令；无法映射的按键返回 null。 */
export function toBridgeCommand(event: InputEvent): BridgeCommand | null {
  switch (event.type) {
    case 'mouse-move':
      return { t: 'move', x: Math.round(event.x), y: Math.round(event.y) }
    case 'mouse-move-relative':
      return { t: 'relmove', dx: Math.round(event.deltaX), dy: Math.round(event.deltaY) }
    case 'mouse-down':
      return { t: 'down', b: event.button }
    case 'mouse-up':
      return { t: 'up', b: event.button }
    case 'mouse-wheel':
      return { t: 'wheel', d: event.deltaY < 0 ? 1 : -1 }
    case 'key-down':
    case 'key-up': {
      const vk = resolveVirtualKey(event.key, event.code)
      if (vk === null) return null
      return {
        t: event.type === 'key-down' ? 'keydown' : 'keyup',
        vk,
        mods: toModifierKeys(event.modifiers),
      }
    }
    case 'text':
      return event.text ? { t: 'text', s: event.text } : null
  }
}

/** 内嵌的 PowerShell 脚本：Add-Type 后循环从 stdin 读取 JSON 命令。 */
export function buildPowerShellScript(): string {
  return `[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

public static class ODInputBridge {
  private const uint KEYUP = 0x0002;
  private const uint WHEEL = 0x0800;
  private const uint LEFTDOWN = 0x0002;
  private const uint LEFTUP = 0x0004;
  private const uint RIGHTDOWN = 0x0008;
  private const uint RIGHTUP = 0x0010;
  private const uint MIDDLEDOWN = 0x0020;
  private const uint MIDDLEUP = 0x0040;
  private const uint MOVE = 0x0001;
  private const uint ABSOLUTE = 0x8000;

  [StructLayout(LayoutKind.Sequential)]
  private struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Explicit)]
  private struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct INPUT {
    public uint type;
    public INPUTUNION U;
  }

  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] private static extern short VkKeyScanW(char ch);

  private static void Mouse(uint flags, uint data) {
    Mouse(flags, data, 0, 0);
  }

  private static void Mouse(uint flags, uint data, int dx, int dy) {
    INPUT[] input = new INPUT[1];
    input[0].type = 0;
    input[0].U.mi.dx = dx;
    input[0].U.mi.dy = dy;
    input[0].U.mi.dwFlags = flags;
    input[0].U.mi.mouseData = data;
    SendInput(1, input, Marshal.SizeOf(typeof(INPUT)));
  }

  private static void Move(int x, int y) {
    const int SM_XVIRTUALSCREEN = 76;
    const int SM_YVIRTUALSCREEN = 77;
    const int SM_CXVIRTUALSCREEN = 78;
    const int SM_CYVIRTUALSCREEN = 79;
    int left = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int top = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    int height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if (width <= 1 || height <= 1) {
      SetCursorPos(x, y);
      return;
    }
    int dx = (int)Math.Round((x - left) * 65535.0 / (width - 1));
    int dy = (int)Math.Round((y - top) * 65535.0 / (height - 1));
    Mouse(ABSOLUTE | MOVE, 0, dx, dy);
  }

  private static void Key(ushort vk, bool up) {
    INPUT[] input = new INPUT[1];
    input[0].type = 1;
    input[0].U.ki.wVk = vk;
    input[0].U.ki.dwFlags = up ? KEYUP : 0;
    SendInput(1, input, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Run() {
    // 桥接进程必须与 Electron 使用同一套物理坐标，否则高 DPI 下点击会偏移。
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    SetProcessDPIAware();
    var json = new JavaScriptSerializer();
    Console.WriteLine("READY");
    string line;
    while ((line = Console.ReadLine()) != null) {
      try {
        var command = json.Deserialize<Dictionary<string, object>>(line);
        if (command != null) Execute(command);
      } catch {
        // Ignore malformed commands and keep the bridge alive.
      }
    }
  }

  private static void Execute(Dictionary<string, object> command) {
    string type = String(command, "t");
    if (type == "move") {
      Move(Int(command, "x"), Int(command, "y"));
    } else if (type == "relmove") {
      // 不带 ABSOLUTE 标志即相对位移，光标按帧增量移动（游戏/锁定模式）。
      Mouse(MOVE, 0, Int(command, "dx"), Int(command, "dy"));
    } else if (type == "down") {
      string button = String(command, "b");
      if (button == "left") Mouse(LEFTDOWN, 0);
      else if (button == "right") Mouse(RIGHTDOWN, 0);
      else if (button == "middle") Mouse(MIDDLEDOWN, 0);
    } else if (type == "up") {
      string button = String(command, "b");
      if (button == "left") Mouse(LEFTUP, 0);
      else if (button == "right") Mouse(RIGHTUP, 0);
      else if (button == "middle") Mouse(MIDDLEUP, 0);
    } else if (type == "wheel") {
      int delta = Int(command, "d") * 120;
      Mouse(WHEEL, unchecked((uint)delta));
    } else if (type == "keydown") {
      foreach (object modifier in Array(command, "mods")) Key((ushort)Convert.ToInt32(modifier), false);
      Key((ushort)Int(command, "vk"), false);
    } else if (type == "keyup") {
      Key((ushort)Int(command, "vk"), true);
      foreach (object modifier in Array(command, "mods")) Key((ushort)Convert.ToInt32(modifier), true);
    } else if (type == "text") {
      foreach (char ch in String(command, "s").ToCharArray()) {
        short scan = VkKeyScanW(ch);
        if (scan == -1) continue;
        byte vk = (byte)scan;
        bool shift = scan > 255;
        if (shift) Key(0x10, false);
        Key(vk, false);
        Key(vk, true);
        if (shift) Key(0x10, true);
      }
    }
  }

  private static int Int(Dictionary<string, object> command, string key) {
    object value;
    return command.TryGetValue(key, out value) ? Convert.ToInt32(value) : 0;
  }

  private static string String(Dictionary<string, object> command, string key) {
    object value;
    return command.TryGetValue(key, out value) && value != null ? Convert.ToString(value) : "";
  }

  private static object[] Array(Dictionary<string, object> command, string key) {
    object value;
    return command.TryGetValue(key, out value) && value is object[] ? (object[])value : new object[0];
  }
}
'@ -ReferencedAssemblies System.Web.Extensions.dll
[ODInputBridge]::Run()
`
}

/** 常驻 PowerShell 输入桥接进程。 */
export class WindowsInputBridge {
  private alive = true
  private stopping = false

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly scriptPath: string,
  ) {
    child.stderr.on('data', (chunk) => {
      const message = chunk.toString('utf8').trim()
      if (message) console.warn('[orangedesk] Windows 输入桥接 stderr：', message)
    })
    child.on('error', (error) => {
      this.alive = false
      console.warn('[orangedesk] Windows 输入桥接进程错误：', error.message)
    })
    child.on('exit', (code, signal) => {
      this.alive = false
      if (!this.stopping) {
        console.warn(
          '[orangedesk] Windows 输入桥接进程意外退出：',
          `code=${code ?? 'unknown'} signal=${signal ?? 'none'}`,
        )
      }
    })
  }

  static async start(timeout = 5_000): Promise<WindowsInputBridge> {
    const scriptPath = join(tmpdir(), `orangedesk-input-${process.pid}.ps1`)
    await fs.writeFile(scriptPath, buildPowerShellScript(), 'utf8')

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )

    try {
      await waitForReady(child, timeout)
    } catch (error) {
      child.kill()
      await fs.unlink(scriptPath).catch(() => {})
      throw error
    }
    return new WindowsInputBridge(child, scriptPath)
  }

  get isAlive(): boolean {
    return this.alive && !this.child.killed
  }

  /** 发送一条命令，返回是否写入成功。 */
  send(command: BridgeCommand): boolean {
    if (!this.isAlive) return false
    try {
      this.child.stdin.write(`${JSON.stringify(command)}\n`)
      return true
    } catch {
      return false
    }
  }

  stop(): void {
    this.stopping = true
    this.alive = false
    if (this.child.exitCode === null && !this.child.killed) {
      this.child.stdin.end()
      this.child.kill()
    }
    void fs.unlink(this.scriptPath).catch(() => {})
  }
}

function waitForReady(child: ChildProcessWithoutNullStreams, timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`Windows 输入桥接启动超时${stderr ? `：${stderr.slice(-500)}` : ''}`))
    }, timeout)

    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.stderr.off('data', onStderr)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve()
    }

    function onData(chunk: Buffer): void {
      buffer += chunk.toString('utf8')
      if (buffer.includes('READY')) finish()
    }
    function onStderr(chunk: Buffer): void {
      stderr = (stderr + chunk.toString('utf8')).slice(-2_000)
    }
    function onExit(): void {
      finish(new Error(`Windows 输入桥接进程意外退出${stderr ? `：${stderr.slice(-500)}` : ''}`))
    }
    function onError(error: Error): void {
      finish(new Error(`Windows 输入桥接进程错误：${error.message}`))
    }

    child.stdout.on('data', onData)
    child.stderr.on('data', onStderr)
    child.on('exit', onExit)
    child.on('error', onError)
  })
}
