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
  /** 强制重新跟随系统当前输入桌面（锁屏/UAC 切换后由 TS 侧主动触发）。 */
  | { t: 'sync-desktop' }
  /** 发送 Ctrl+Alt+Del（SAS）；需要 SYSTEM 权限，失败时回报 SAS-ERR。 */
  | { t: 'sas' }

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
  private const uint DESKTOP_READOBJECTS = 0x0001;
  private const uint DESKTOP_WRITEOBJECTS = 0x0080;
  private static IntPtr inputDesktop = IntPtr.Zero;
  private static DateTime lastSyncAt = DateTime.MinValue;
  // 上次跟随失败时不吃 400ms 节流：锁屏瞬间第一条输入就应立即重试切桌面，
  // 否则密码框前几下按键会落到旧桌面被系统丢弃。
  private static bool lastSyncFailed = false;
  // 已按下的修饰键集合：协议每次携带的是当前修饰快照，桥接必须按状态
  // 增减修饰键。旧实现每次 keydown/keyup 都重按/重放全部修饰键，
  // 按住 Ctrl 点第二个键时 Ctrl 会被第一个键的 keyup 提前抬起，
  // 组合键（Ctrl+C/V、Shift+方向键等）从第二个键起全部失效。
  private static readonly HashSet<ushort> pressedModifiers = new HashSet<ushort>();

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
  [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError = true)] private static extern bool SetThreadDesktop(IntPtr hDesktop);
  [DllImport("kernel32.dll")] private static extern int GetCurrentThreadId();
  [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetThreadDesktop(int id);
  [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformationW(IntPtr h, int index, IntPtr pv, int len, out int required);
  [DllImport("sas.dll", SetLastError = true)] private static extern bool SendSAS(bool asUser);

  private static string NameOf(IntPtr handle) {
    if (handle == IntPtr.Zero) return "";
    int required;
    GetUserObjectInformationW(handle, 2, IntPtr.Zero, 0, out required);
    if (required <= 0) return "";
    IntPtr buffer = Marshal.AllocHGlobal(required);
    try {
      if (!GetUserObjectInformationW(handle, 2, buffer, required, out required)) return "";
      return Marshal.PtrToStringUni(buffer) ?? "";
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
  }

  private static void Report(string line) {
    Console.WriteLine(line);
    Console.Out.Flush();
  }

  /**
   * 把注入线程切到系统「当前输入桌面」。
   * 锁屏与 UAC 提权时输入桌面由 Winlogon 持有，只有切过去 SendInput 才会
   * 落到密码框与提权弹窗上；切不动（权限不足）就留在原桌面继续注入。
   * 当前线程已在输入桌面上时必须跳过切换：同名桌面执行 SetThreadDesktop
   * 后该线程的 SendInput 会全部被拒绝（错误码 5），注入静默失效。
   */
  private static void SyncDesktop(bool force) {
    if (!force && !lastSyncFailed && (DateTime.UtcNow - lastSyncAt).TotalMilliseconds < 400) return;
    lastSyncAt = DateTime.UtcNow;
    IntPtr handle = OpenInputDesktop(0, false, DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS);
    if (handle == IntPtr.Zero) {
      lastSyncFailed = true;
      Report("DESKTOP-ERR " + Marshal.GetLastWin32Error());
      return;
    }
    string inputName = NameOf(handle);
    IntPtr current = GetThreadDesktop(GetCurrentThreadId());
    if (current != IntPtr.Zero && current != handle && NameOf(current) == inputName) {
      // 线程已经在输入桌面上（名字一致即同一桌面），无需切换。
      CloseDesktop(handle);
      lastSyncFailed = false;
      Report("DESKTOP " + inputName);
      return;
    }
    if (!SetThreadDesktop(handle)) {
      int error = Marshal.GetLastWin32Error();
      CloseDesktop(handle);
      lastSyncFailed = true;
      Report("DESKTOP-ERR " + error);
      return;
    }
    if (inputDesktop != IntPtr.Zero) CloseDesktop(inputDesktop);
    inputDesktop = handle;
    lastSyncFailed = false;
    Report("DESKTOP " + inputName);
  }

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
    // 注入跑在专用线程上：主线程持有控制台窗口，SetThreadDesktop 会失败，
    // 而只有切到输入桌面的线程才能让 SendInput 命中锁屏与提权弹窗。
    System.Threading.Thread worker = new System.Threading.Thread(Loop);
    worker.IsBackground = true;
    worker.Start();
    // 主线程挂住等待：后台线程不能单独维持进程存活，
    // 主线程一返回 CLR 就会在注入线程工作途中关停进程。
    worker.Join();
  }

  private static void Loop() {
    var json = new JavaScriptSerializer();
    Report("READY");
    SyncDesktop(true);
    string line;
    while ((line = Console.ReadLine()) != null) {
      try {
        var command = json.Deserialize<Dictionary<string, object>>(line);
        if (command == null) continue;
        string type = String(command, "t");
        if (type == "sync-desktop") {
          SyncDesktop(true);
          continue;
        }
        if (type == "sas") {
          if (SendSAS(false)) Report("SAS-OK");
          else Report("SAS-ERR " + Marshal.GetLastWin32Error());
          continue;
        }
        // 每条注入命令前跟随一次输入桌面（内部按 400ms 节流）。
        SyncDesktop(false);
        Execute(command);
      } catch {
        // Ignore malformed commands and keep the bridge alive.
      }
    }
  }

  private static void Execute(Dictionary<string, object> command) {
    string type = String(command, "t");
    if (type == "sync-desktop" || type == "sas") {
      return;
    } else if (type == "move") {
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
      ushort vk = (ushort)Int(command, "vk");
      // 先补齐本事件快照中尚未按下的修饰键，再按目标键；目标键本身
      // 是修饰键时只按一次（不再重复按下 mods 里的同键）。
      foreach (object modifier in Array(command, "mods")) {
        ushort mod = (ushort)Convert.ToInt32(modifier);
        if (mod == vk) continue;
        if (pressedModifiers.Add(mod)) Key(mod, false);
      }
      if (IsModifier(vk)) pressedModifiers.Add(vk);
      Key(vk, false);
    } else if (type == "keyup") {
      ushort vk = (ushort)Int(command, "vk");
      Key(vk, true);
      if (IsModifier(vk)) pressedModifiers.Remove(vk);
      // 只抬起快照中已不在的修饰键：按住 Ctrl 松开普通键时 Ctrl 仍在
      // 快照内，必须保持按下；松开 Ctrl 本身时快照已不含它，抬起它。
      HashSet<ushort> wanted = new HashSet<ushort>();
      foreach (object modifier in Array(command, "mods")) wanted.Add((ushort)Convert.ToInt32(modifier));
      List<ushort> release = new List<ushort>();
      foreach (ushort mod in pressedModifiers) if (!wanted.Contains(mod)) release.Add(mod);
      foreach (ushort mod in release) {
        pressedModifiers.Remove(mod);
        Key(mod, true);
      }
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

  private static bool IsModifier(ushort vk) {
    return vk == 0x10 || vk == 0x11 || vk == 0x12 || vk == 0x5B || vk == 0x5C;
  }
}
'@ -ReferencedAssemblies System.Web.Extensions.dll
[ODInputBridge]::Run()
`
}

/** 桥接进程回报的桌面/ SAS 状态行。 */
export interface BridgeStatus {
  /** 当前注入所在的输入桌面名称；未同步过时为空串。 */
  desktop: string
  /** 最近一次跟随输入桌面失败的原因，成功时为空串。 */
  desktopError: string
  /** SAS 是否可用：未知为 null，可用为 true，被系统拒绝为 false。 */
  sasAvailable: boolean | null
}

/** 常驻 PowerShell 输入桥接进程。 */
export class WindowsInputBridge {
  private alive = true
  private stopping = false
  private status: BridgeStatus = { desktop: '', desktopError: '', sasAvailable: null }
  private stdoutBuffer = ''
  private statusListener: ((status: BridgeStatus) => void) | null = null
  /** 等待中的 SAS 结果回调：SendSAS 是异步回执，旧实现只回 stdin 写入
   *  成功就报 ok，系统拒绝时界面仍提示「已发送」。改为等待 SAS-OK/SAS-ERR。 */
  private sasWaiters: Array<(ok: boolean) => void> = []

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly scriptPath: string,
  ) {
    child.stdout.on('data', (chunk) => this.consumeStdout(chunk.toString('utf8')))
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

  /**
   * 启动常驻桥接进程。
   * timeout 覆盖 Add-Type 冷启动编译：首次加载 C# 源码在慢盘/杀软扫描下可达十几秒，
   * 等太久不如直接降级，因此给到 15 秒并在此明确标注。
   */
  static async start(timeout = 15_000): Promise<WindowsInputBridge> {
    const scriptPath = join(tmpdir(), `orangedesk-input-${process.pid}.ps1`)
    // Windows PowerShell 5.1 按系统 ANSI 代码页读取无 BOM 的 UTF-8 脚本，
    // 脚本内中文注释会被解码成乱码并打断 Add-Type 的 C# 解析，因此必须带 BOM 落盘。
    await fs.writeFile(scriptPath, `\uFEFF${buildPowerShellScript()}`, 'utf8')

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

  /** 当前输入桌面状态（桌面名、失败原因、SAS 可用性）。 */
  get bridgeStatus(): BridgeStatus {
    return this.status
  }

  /** 注册输入桌面/SAS 状态变化回调；同一时刻只保留最后一个监听者。 */
  onStatusChanged(listener: (status: BridgeStatus) => void): void {
    this.statusListener = listener
  }

  /** 解析桥接进程 stdout 的状态行；READY 之外的行都按状态处理。 */
  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk
    const lines = this.stdoutBuffer.split('\n')
    this.stdoutBuffer = lines.pop() ?? ''
    for (const raw of lines) {
      const line = raw.trim()
      if (!line || line === 'READY') continue
      if (line.startsWith('DESKTOP-ERR ')) {
        this.status = { ...this.status, desktopError: line.slice('DESKTOP-ERR '.length).trim() }
      } else if (line.startsWith('DESKTOP ')) {
        const desktop = line.slice('DESKTOP '.length).trim()
        this.status = { ...this.status, desktop, desktopError: '' }
      } else if (line === 'SAS-OK') {
        this.status = { ...this.status, sasAvailable: true }
        this.resolveSasWaiters(true)
      } else if (line.startsWith('SAS-ERR ')) {
        this.status = { ...this.status, sasAvailable: false }
        this.resolveSasWaiters(false)
      }
      this.statusListener?.(this.status)
    }
  }

  private resolveSasWaiters(ok: boolean): void {
    const waiters = this.sasWaiters
    this.sasWaiters = []
    waiters.forEach((resolve) => resolve(ok))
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

  /** 请求立即重新跟随输入桌面（会话建立、锁屏恢复后调用）。 */
  syncDesktop(): boolean {
    return this.send({ t: 'sync-desktop' })
  }

  /** 发送 Ctrl+Alt+Del 并等待桥接回执（SAS-OK/SAS-ERR），超时按失败处理。
   * 需要 SYSTEM 权限，未安装服务时普通用户进程会被系统拒绝。 */
  sendSecureAttentionSequence(timeoutMs = 3_000): Promise<boolean> {
    if (!this.send({ t: 'sas' })) return Promise.resolve(false)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.sasWaiters = this.sasWaiters.filter((waiter) => waiter !== resolve)
        resolve(false)
      }, timeoutMs)
      this.sasWaiters.push((ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
    })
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
