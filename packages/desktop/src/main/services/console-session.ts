import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 本机控制台会话与输入桌面探测结果。
 *
 * 远控产品能不能操作「锁屏 / 登录界面 / UAC 提权弹窗」，取决于两件事：
 * 1. 当前进程在不在活动控制台的会话里（服务在 Session 0 时看不到用户桌面）；
 * 2. 当前进程能不能打开系统的「当前输入桌面」（锁屏时它由 Winlogon 持有，
 *    需要 SYSTEM 或足够的桌面权限）。
 * 这两项决定被控端能否上报 secureDesktop 能力，因此一律实测，不凭配置猜测。
 */
export interface ConsoleSessionProbe {
  /** 探测是否跑完（false 表示脚本本身失败，字段不可信）。 */
  ok: boolean
  /** 当前进程所在的 Windows 会话 id。 */
  ownSessionId: number
  /** 控制台会话 id（插着显示器、用户在敲键盘的那个会话）。 */
  consoleSessionId: number
  /** 当前进程所在的窗口站名称，服务进程为 Service-0x…，交互进程为 WinSta0。 */
  windowStation: string
  /** 当前进程主线程所在的桌面名称。 */
  threadDesktop: string
  /** 当前输入桌面名称；打不开时为空串。 */
  inputDesktop: string
  /** 打开输入桌面失败的原因（拒绝访问/找不到桌面等），成功时为空串。 */
  inputDesktopError: string
  /** 当前线程桌面与输入桌面是否为同一个（true 表示已在输入桌面上）。 */
  onInputDesktop: boolean
  /** 能否打开输入桌面；这是能否触达锁屏/UAC 的关键前提。 */
  inputDesktopOpenable: boolean
  /** 控制台会话是否已被锁（输入桌面与线程桌面不同，例如 Winlogon）。 */
  locked: boolean
  /** 是否以 SYSTEM 身份运行（服务模式）。 */
  runAsSystem: boolean
  /** 是否以提升后的管理员令牌运行。 */
  elevated: boolean
  /** 控制台会话登录的用户名；无权限查询或无人登录时为空串。 */
  consoleUser: string
  /** 控制台会话状态码（WTSConnectState），无权限查询时为 -1。 */
  consoleSessionState: number
  /** 脚本层面的错误说明。 */
  error: string
}

function emptyProbe(): ConsoleSessionProbe {
  return {
    ok: false,
    ownSessionId: -1,
    consoleSessionId: -1,
    windowStation: '',
    threadDesktop: '',
    inputDesktop: '',
    inputDesktopError: '',
    onInputDesktop: false,
    inputDesktopOpenable: false,
    locked: false,
    runAsSystem: false,
    elevated: false,
    consoleUser: '',
    consoleSessionState: -1,
    error: '未执行探测',
  }
}

/** 解析 PowerShell 输出的一行 JSON，畸形行返回 null。 */
export function parseProbeLine(line: string): Partial<ConsoleSessionProbe> | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>
    if (value && typeof value === 'object') return value as Partial<ConsoleSessionProbe>
    return null
  } catch {
    return null
  }
}

/**
 * 由探测结果推导上报给其他设备的能力位：
 * - service：本机具备常驻在线通道。进程自身在会话 0（SYSTEM 服务），
 *   或外部系统服务在线（serviceOnline=true，服务负责登录后拉起并保活代理）时为 true；
 *   两者都没有的交互实例为 false。
 * - secureDesktop：能否打开系统当前输入桌面，是触达锁屏/登录界面/UAC 的关键前提。
 * 探测失败（ok=false）时 secureDesktop 按保守值 false 上报；
 * 未探测且未提供 serviceOnline 时返回 null 表示不上报。
 */
export function deriveSessionCapabilities(
  probe: ConsoleSessionProbe | null,
  serviceOnline: boolean | null = null,
): { service: boolean; secureDesktop: boolean } | null {
  if (!probe) {
    return serviceOnline === null ? null : { service: serviceOnline, secureDesktop: false }
  }
  return {
    service: (probe.ok && probe.ownSessionId === 0) || serviceOnline === true,
    secureDesktop: probe.ok && probe.inputDesktopOpenable,
  }
}

/** 把探测脚本输出的字段归一化为完整探测结果，缺失字段取保守默认值。 */
export function normalizeProbe(raw: Partial<ConsoleSessionProbe>): ConsoleSessionProbe {
  const number = (value: unknown): number => (typeof value === 'number' ? value : -1)
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const flag = (value: unknown): boolean => value === true
  const base = emptyProbe()
  return {
    ...base,
    ok: flag(raw.ok),
    ownSessionId: number(raw.ownSessionId),
    consoleSessionId: number(raw.consoleSessionId),
    windowStation: text(raw.windowStation),
    threadDesktop: text(raw.threadDesktop),
    inputDesktop: text(raw.inputDesktop),
    inputDesktopError: text(raw.inputDesktopError),
    onInputDesktop: flag(raw.onInputDesktop),
    inputDesktopOpenable: flag(raw.inputDesktopOpenable),
    locked: flag(raw.locked),
    runAsSystem: flag(raw.runAsSystem),
    elevated: flag(raw.elevated),
    consoleUser: text(raw.consoleUser),
    consoleSessionState: raw.consoleSessionState === undefined ? -1 : number(raw.consoleSessionState),
    error: text(raw.error),
  }
}

/**
 * 探测脚本：输出单行 JSON 后退出。
 * 每项都单独兜底，任一 API 不可用只影响对应字段，不影响其余探测结果。
 */
export function buildConsoleSessionScript(): string {
  return `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -ReferencedAssemblies System.Web.Extensions.dll -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Web.Script.Serialization;

public static class ODConsoleSession {
  private const int WTSUserName = 5;
  private const int WTSConnectState = 9;
  private const uint DESKTOP_READOBJECTS = 0x0001;
  private const uint DESKTOP_WRITEOBJECTS = 0x0080;

  [DllImport("kernel32.dll")] private static extern uint WTSGetActiveConsoleSessionId();
  // 不带 CharSet 时 .NET 默认按 ANSI 解析入口点（A 版 API），返回的单字节字符串
  // 被 PtrToStringUni 读成乱码，因此所有返回字符串的 API 必须显式声明 Unicode。
  [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool WTSQuerySessionInformationW(IntPtr hServer, uint sessionId, int level, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] private static extern void WTSFreeMemory(IntPtr pointer);
  [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformationW(IntPtr h, int index, IntPtr pv, int len, out int required);
  [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(int threadId);
  [DllImport("user32.dll")] private static extern IntPtr GetProcessWindowStation();
  [DllImport("kernel32.dll")] private static extern int GetCurrentThreadId();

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

  private static string SessionString(uint sessionId, int level) {
    IntPtr buffer;
    int bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, level, out buffer, out bytes)) return "";
    try {
      return Marshal.PtrToStringUni(buffer) ?? "";
    } finally {
      WTSFreeMemory(buffer);
    }
  }

  private static int SessionInt(uint sessionId, int level) {
    IntPtr buffer;
    int bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, level, out buffer, out bytes) || bytes < 4) return -1;
    try {
      return Marshal.ReadInt32(buffer);
    } finally {
      WTSFreeMemory(buffer);
    }
  }

  public static void Run() {
    var result = new System.Collections.Generic.Dictionary<string, object>();
    try {
      int own = System.Diagnostics.Process.GetCurrentProcess().SessionId;
      result["ok"] = true;
      result["ownSessionId"] = own;
      result["consoleSessionId"] = (int)WTSGetActiveConsoleSessionId();
      result["windowStation"] = NameOf(GetProcessWindowStation());
      result["threadDesktop"] = NameOf(GetThreadDesktop(GetCurrentThreadId()));

      IntPtr input = OpenInputDesktop(0, false, DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS);
      if (input == IntPtr.Zero) {
        result["inputDesktop"] = "";
        result["inputDesktopError"] = "OpenInputDesktop 失败，错误码 " + Marshal.GetLastWin32Error();
        result["inputDesktopOpenable"] = false;
        result["onInputDesktop"] = false;
        result["locked"] = false;
      } else {
        string inputName = NameOf(input);
        result["inputDesktop"] = inputName;
        result["inputDesktopError"] = "";
        result["inputDesktopOpenable"] = true;
        result["onInputDesktop"] = string.Equals(inputName, (string)result["threadDesktop"], StringComparison.OrdinalIgnoreCase);
        result["locked"] = !((bool)result["onInputDesktop"]);
      }

      WindowsIdentity identity = WindowsIdentity.GetCurrent();
      result["runAsSystem"] = identity.IsSystem;
      bool elevated;
      try {
        elevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
      } catch {
        elevated = false;
      }
      result["elevated"] = elevated;

      uint consoleSession = WTSGetActiveConsoleSessionId();
      int consoleId = unchecked((int)consoleSession);
      // 无活动控制台会话时 API 返回 0xFFFFFFFF；此时按「无用户登录」上报。
      if (consoleId < 0) {
        result["consoleUser"] = "";
        result["consoleSessionState"] = -1;
      } else {
        uint consoleIdUnsigned = (uint)consoleId;
        result["consoleUser"] = SessionString(consoleIdUnsigned, WTSUserName);
        result["consoleSessionState"] = SessionInt(consoleIdUnsigned, WTSConnectState);
      }
    } catch (Exception error) {
      result["ok"] = false;
      result["error"] = error.Message;
    }
    // 直接写 UTF-8 字节：PowerShell 宿主会用控制台代码页重新编码 Console 输出，
    // 桌面/窗口站名称经宿主转手会出现乱码，绕开宿主才能拿到原始名称。
    var writer = new System.IO.StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false));
    writer.WriteLine(new JavaScriptSerializer().Serialize(result));
    writer.Flush();
  }
}
'@
[ODConsoleSession]::Run()`
}

export interface ConsoleSessionOptions {
  /** 探测超时（毫秒）；超时按失败处理，不阻塞调用方。 */
  timeoutMs?: number
}

/**
 * 控制台会话探测：每次拉起一个 PowerShell 进程跑一次性探测。
 * 探测在启动时与用户主动刷新时各跑一次，不常驻进程。
 */
export class ConsoleSessionService {
  private cached: ConsoleSessionProbe | null = null

  constructor(private readonly options: ConsoleSessionOptions = {}) {}

  /** 最近一次探测结果；未探测过时为 null。 */
  get lastProbe(): ConsoleSessionProbe | null {
    return this.cached
  }

  /** 能否触达锁屏/登录界面/UAC 所在的安全桌面（上报能力位用）。 */
  get canReachSecureDesktop(): boolean {
    return this.cached?.inputDesktopOpenable === true
  }

  /** 当前是否以服务会话（Session 0）身份运行。 */
  get runsAsService(): boolean {
    const probe = this.cached
    if (!probe) return false
    // 会话 0 是 SCM 启动服务所在的会话：落在 0 就说明进程运行在服务里，
    // 看不到用户桌面，锁屏与 UAC 需要额外的服务侧支持。
    return probe.ownSessionId === 0
  }

  /** 执行一次探测并缓存结果；force 为 true 时忽略缓存。 */
  async probe(force = false): Promise<ConsoleSessionProbe> {
    if (this.cached && !force) return this.cached
    this.cached = await this.runProbe()
    return this.cached
  }

  private async runProbe(): Promise<ConsoleSessionProbe> {
    const timeout = this.options.timeoutMs ?? 15_000
    const scriptPath = join(tmpdir(), `orangedesk-console-${process.pid}-${Date.now()}.ps1`)
    try {
      // Windows PowerShell 5.1 会把无 BOM 的 UTF-8 按系统 ANSI 代码页解析，
      // 脚本里的中文注释与字符串会被解码成乱码并打断 C# 语法，因此必须带 BOM 落盘。
      await fs.writeFile(scriptPath, `\uFEFF${buildConsoleSessionScript()}`, 'utf8')
      const { stdout, stderr } = await this.execute(scriptPath, timeout)
      // 逐行找 JSON：Add-Type 警告或 PowerShell 提示行会混在输出里。
      const line = stdout
        .split('\n')
        .map((item) => item.trim())
        .find((item) => item.startsWith('{') && item.endsWith('}'))
      const parsed = line ? parseProbeLine(line) : null
      if (!parsed) {
        const reason = stderr.replace(/\s+/g, ' ').trim().slice(-400)
        throw new Error(reason ? `控制台会话探测无结果：${reason}` : '控制台会话探测无结果')
      }
      return normalizeProbe(parsed)
    } catch (error) {
      const failed = emptyProbe()
      failed.error = error instanceof Error ? error.message : String(error)
      return failed
    } finally {
      void fs.unlink(scriptPath).catch(() => {})
    }
  }

  private execute(scriptPath: string, timeout: number): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      )
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        reject(new Error('控制台会话探测超时'))
      }, timeout)

      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve({ stdout, stderr })
      }

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.stdout.on('end', () => finish())
      child.on('exit', () => finish())
      child.on('error', (error) => finish(error))
    })
  }
}
