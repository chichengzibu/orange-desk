// 登录前/锁屏键鼠注入助手：运行在控制台会话内（用户身份），接收服务
// 经命名管道转发的输入命令，切到系统当前输入桌面后 SendInput。
//
// 为什么需要助手：SYSTEM 服务运行在 Session 0，没有输入桌面，无法直接
// 向用户会话的 winlogon 安全桌面注入；必须以控制台用户令牌
// （WTSQueryUserToken + CreateProcessAsUser）拉起本进程，助手线程
// OpenInputDesktop/SetThreadDesktop 跟随输入桌面，与桌面端 PowerShell
// 输入桥同一套机制（修饰键按状态增减、跟随失败立即重试）。
//
// 协议：命名管道 orangedesk-input，UTF-8 JSON 行：
//   {t:"move",x,y,sw,sh} {t:"relmove",dx,dy} {t:"down"|"up",b}
//   {t:"wheel",d} {t:"keydown"|"keyup",key,code,mods} {t:"text",s}
//   {t:"sync-desktop"} {t:"ping"} -> 回复 PONG；{t:"stop"} -> 退出。
// 编译：与 OrangeDeskService.cs 同属一个程序集（scripts/build-service.mjs）。
// 注意：in-box csc 仅支持 C# 5 语法（无字符串插值、无 ?.、无 out var）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace OrangeDesk.Service
{
  /// <summary>会话内输入助手：管道收命令、跟随输入桌面、SendInput。</summary>
  public static class InputHelper
  {
    public const string PipeName = "orangedesk-input";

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
    private static bool lastSyncFailed = false;
    private static DateTime lastDesktopErrorLog = DateTime.MinValue;
    private static readonly HashSet<ushort> pressedModifiers = new HashSet<ushort>();

    /// <summary>助手入口：连接服务管道并处理命令，直到管道断开或收到 stop。</summary>
    public static void Run()
    {
      // 与服务/桌面端一致的物理坐标：Per-Monitor V2 感知。
      try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
      try { Native.SetProcessDPIAware(); } catch { }
      Log("助手启动，等待服务管道 " + PipeName);
      NamedPipeClientStream client = ConnectPipe();
      if (client == null)
      {
        Log("助手连接服务管道超时，退出");
        return;
      }
      try
      {
        StreamReader reader = new StreamReader(client, new UTF8Encoding(false));
        StreamWriter writer = new StreamWriter(client, new UTF8Encoding(false));
        writer.AutoFlush = true;
        JavaScriptSerializer json = new JavaScriptSerializer();
        SyncDesktop(true);
        string line;
        while ((line = reader.ReadLine()) != null)
        {
          try
          {
            Dictionary<string, object> command = json.Deserialize<Dictionary<string, object>>(line);
            if (command == null) continue;
            string type = Str(command, "t");
            if (type == "sync-desktop") { SyncDesktop(true); continue; }
            if (type == "ping") { writer.WriteLine("PONG"); continue; }
            if (type == "stop") { Log("助手收到 stop，退出"); return; }
            SyncDesktop(false);
            Execute(command, type);
          }
          catch
          {
            // 畸形命令不影响助手存活。
          }
        }
        Log("助手管道断开，退出");
      }
      catch (Exception error)
      {
        Log("助手异常退出：" + error.Message);
      }
      finally
      {
        try { client.Dispose(); } catch { }
      }
    }

    private static NamedPipeClientStream ConnectPipe()
    {
      DateTime deadline = DateTime.UtcNow.AddSeconds(15);
      while (DateTime.UtcNow < deadline)
      {
        try
        {
          NamedPipeClientStream client = new NamedPipeClientStream(
            ".", PipeName, PipeDirection.InOut, PipeOptions.None);
          client.Connect(2000);
          return client;
        }
        catch
        {
          Thread.Sleep(250);
        }
      }
      return null;
    }

    private static void Log(string message)
    {
      try
      {
        string dir = Path.Combine(
          Environment.GetEnvironmentVariable("ProgramData") ?? "C:\\ProgramData", "OrangeDesk");
        Directory.CreateDirectory(dir);
        string path = Path.Combine(dir, "input-helper.log");
        try
        {
          if (new FileInfo(path).Length > 1024 * 1024) File.Delete(path);
        }
        catch { }
        File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, new UTF8Encoding(false));
      }
      catch
      {
        // 日志写不进不影响注入。
      }
    }

    private static void SyncDesktop(bool force)
    {
      if (!force && !lastSyncFailed && (DateTime.UtcNow - lastSyncAt).TotalMilliseconds < 400) return;
      lastSyncAt = DateTime.UtcNow;
      IntPtr handle = Native.OpenInputDesktop(0, false, DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS);
      if (handle == IntPtr.Zero)
      {
        lastSyncFailed = true;
        LogDesktopError("OpenInputDesktop failed, code " + Marshal.GetLastWin32Error());
        return;
      }
      string inputName = NameOf(handle);
      IntPtr current = Native.GetThreadDesktop(Native.GetCurrentThreadId());
      if (current != IntPtr.Zero && current != handle && NameOf(current) == inputName)
      {
        Native.CloseDesktop(handle);
        lastSyncFailed = false;
        return;
      }
      if (!Native.SetThreadDesktop(handle))
      {
        int error = Marshal.GetLastWin32Error();
        Native.CloseDesktop(handle);
        lastSyncFailed = true;
        LogDesktopError("SetThreadDesktop failed, code " + error);
        return;
      }
      if (inputDesktop != IntPtr.Zero) Native.CloseDesktop(inputDesktop);
      inputDesktop = handle;
      lastSyncFailed = false;
    }

    private static void LogDesktopError(string message)
    {
      if ((DateTime.UtcNow - lastDesktopErrorLog).TotalSeconds < 5) return;
      lastDesktopErrorLog = DateTime.UtcNow;
      Log("输入桌面跟随失败：" + message + "（注入将落到旧桌面直至恢复）");
    }

    private static string NameOf(IntPtr handle)
    {
      if (handle == IntPtr.Zero) return "";
      int required;
      Native.GetUserObjectInformationW(handle, 2, IntPtr.Zero, 0, out required);
      if (required <= 0) return "";
      IntPtr buffer = Marshal.AllocHGlobal(required);
      try
      {
        if (!Native.GetUserObjectInformationW(handle, 2, buffer, required, out required)) return "";
        return Marshal.PtrToStringUni(buffer) ?? "";
      }
      finally
      {
        Marshal.FreeHGlobal(buffer);
      }
    }

    private static void Mouse(uint flags, uint data)
    {
      Mouse(flags, data, 0, 0);
    }

    private static void Mouse(uint flags, uint data, int dx, int dy)
    {
      Native.INPUT[] input = new Native.INPUT[1];
      input[0].type = 0;
      input[0].U.mi.dx = dx;
      input[0].U.mi.dy = dy;
      input[0].U.mi.dwFlags = flags;
      input[0].U.mi.mouseData = data;
      Native.SendInput(1, input, Marshal.SizeOf(typeof(Native.INPUT)));
    }

    /// <summary>把帧像素坐标换算到物理虚拟屏后做绝对移动（控制端发送的是画面帧像素）。</summary>
    private static void Move(int x, int y, int screenWidth, int screenHeight)
    {
      int left = Native.GetSystemMetrics(76);
      int top = Native.GetSystemMetrics(77);
      int width = Native.GetSystemMetrics(78);
      int height = Native.GetSystemMetrics(79);
      if (width <= 1 || height <= 1) return;
      int px = screenWidth > 1 ? left + (int)Math.Round(x * (double)width / screenWidth) : x;
      int py = screenHeight > 1 ? top + (int)Math.Round(y * (double)height / screenHeight) : y;
      if (px < left) px = left;
      if (py < top) py = top;
      if (px > left + width - 1) px = left + width - 1;
      if (py > top + height - 1) py = top + height - 1;
      int dx = (int)Math.Round((px - left) * 65535.0 / (width - 1));
      int dy = (int)Math.Round((py - top) * 65535.0 / (height - 1));
      Mouse(ABSOLUTE | MOVE, 0, dx, dy);
    }

    private static void Key(ushort vk, bool up)
    {
      Native.INPUT[] input = new Native.INPUT[1];
      input[0].type = 1;
      input[0].U.ki.wVk = vk;
      input[0].U.ki.dwFlags = up ? KEYUP : 0;
      Native.SendInput(1, input, Marshal.SizeOf(typeof(Native.INPUT)));
    }

    private static bool IsModifier(ushort vk)
    {
      return vk == 0x10 || vk == 0x11 || vk == 0x12 || vk == 0x5B || vk == 0x5C;
    }

    private static void Execute(Dictionary<string, object> command, string type)
    {
      if (type == "move")
      {
        Move(Int(command, "x"), Int(command, "y"), Int(command, "sw"), Int(command, "sh"));
      }
      else if (type == "relmove")
      {
        Mouse(MOVE, 0, Int(command, "dx"), Int(command, "dy"));
      }
      else if (type == "down")
      {
        string button = Str(command, "b");
        if (button == "left") Mouse(LEFTDOWN, 0);
        else if (button == "right") Mouse(RIGHTDOWN, 0);
        else if (button == "middle") Mouse(MIDDLEDOWN, 0);
      }
      else if (type == "up")
      {
        string button = Str(command, "b");
        if (button == "left") Mouse(LEFTUP, 0);
        else if (button == "right") Mouse(RIGHTUP, 0);
        else if (button == "middle") Mouse(MIDDLEUP, 0);
      }
      else if (type == "wheel")
      {
        Mouse(WHEEL, unchecked((uint)(Int(command, "d") * 120)));
      }
      else if (type == "keydown")
      {
        ushort vk = ResolveVirtualKey(Str(command, "key"), Str(command, "code"));
        if (vk == 0) return;
        HashSet<ushort> wanted = ModifierSet(Int(command, "mods"));
        foreach (ushort mod in wanted)
        {
          if (mod == vk) continue;
          if (pressedModifiers.Add(mod)) Key(mod, false);
        }
        if (IsModifier(vk)) pressedModifiers.Add(vk);
        Key(vk, false);
      }
      else if (type == "keyup")
      {
        ushort vk = ResolveVirtualKey(Str(command, "key"), Str(command, "code"));
        if (vk == 0) return;
        Key(vk, true);
        if (IsModifier(vk)) pressedModifiers.Remove(vk);
        HashSet<ushort> wanted = ModifierSet(Int(command, "mods"));
        List<ushort> release = new List<ushort>();
        foreach (ushort mod in pressedModifiers) if (!wanted.Contains(mod)) release.Add(mod);
        foreach (ushort mod in release)
        {
          pressedModifiers.Remove(mod);
          Key(mod, true);
        }
      }
      else if (type == "text")
      {
        foreach (char ch in Str(command, "s").ToCharArray())
        {
          short scan = Native.VkKeyScanW(ch);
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

    private static HashSet<ushort> ModifierSet(int mask)
    {
      HashSet<ushort> set = new HashSet<ushort>();
      if ((mask & 1) != 0) set.Add(0x10);
      if ((mask & 2) != 0) set.Add(0x11);
      if ((mask & 4) != 0) set.Add(0x12);
      if ((mask & 8) != 0) set.Add(0x5B);
      return set;
    }

    /// <summary>浏览器键名/代码映射为 Windows 虚拟键码；无法映射返回 0（与桌面端 resolveVirtualKey 同规则）。</summary>
    public static ushort ResolveVirtualKey(string key, string code)
    {
      string lower = (key ?? "").ToLowerInvariant();
      switch (lower)
      {
        case "enter": return 0x0D;
        case "tab": return 0x09;
        case "escape": case "esc": return 0x1B;
        case "backspace": return 0x08;
        case " ": case "space": case "spacebar": return 0x20;
        case "shift": return 0x10;
        case "control": case "ctrl": return 0x11;
        case "alt": return 0x12;
        case "meta": case "os": case "win": return 0x5B;
        case "arrowup": return 0x26;
        case "arrowdown": return 0x28;
        case "arrowleft": return 0x25;
        case "arrowright": return 0x27;
        case "delete": case "del": return 0x2E;
        case "home": return 0x24;
        case "end": return 0x23;
        case "pageup": return 0x21;
        case "pagedown": return 0x22;
        case "insert": return 0x2D;
        case "capslock": return 0x14;
        case "`": return 0xC0;
        case "-": return 0xBD;
        case "=": return 0xBB;
        case "[": return 0xDB;
        case "]": return 0xDD;
        case "\\": return 0xDC;
        case ";": return 0xBA;
        case "'": return 0xDE;
        case ",": return 0xBC;
        case ".": return 0xBE;
        case "/": return 0xBF;
      }
      if (lower.Length >= 2 && lower[0] == 'f' && lower.Length <= 3)
      {
        int n;
        if (int.TryParse(lower.Substring(1), out n) && n >= 1 && n <= 12) return (ushort)(0x70 + n - 1);
      }
      if (lower.Length == 1 && lower[0] >= 'a' && lower[0] <= 'z') return (ushort)(0x41 + lower[0] - 'a');
      if (lower.Length == 1 && lower[0] >= '0' && lower[0] <= '9') return (ushort)(0x30 + lower[0] - '0');
      string c = code ?? "";
      if (c.StartsWith("Key") && c.Length == 4 && c[3] >= 'A' && c[3] <= 'Z') return (ushort)(0x41 + c[3] - 'A');
      if (c.StartsWith("Digit") && c.Length == 6 && c[5] >= '0' && c[5] <= '9') return (ushort)(0x30 + c[5] - '0');
      if (c.StartsWith("Numpad") && c.Length == 7 && c[6] >= '0' && c[6] <= '9') return (ushort)(0x60 + c[6] - '0');
      return 0;
    }

    private static int Int(Dictionary<string, object> command, string key)
    {
      object value;
      return command.TryGetValue(key, out value) && value != null ? Convert.ToInt32(value) : 0;
    }

    private static string Str(Dictionary<string, object> command, string key)
    {
      object value;
      return command.TryGetValue(key, out value) && value != null ? Convert.ToString(value) : "";
    }
  }

  /// <summary>以控制台用户身份在 WinSta0\\Default 拉起进程（服务/代理/助手共用模型）。</summary>
  internal static class SessionProcessLauncher
  {
    public static Process LaunchInConsoleSession(string exePath, string arguments, out string reason)
    {
      reason = "";
      uint sessionId = Native.WTSGetActiveConsoleSessionId();
      if (sessionId == 0xFFFFFFFF)
      {
        reason = "no active console session";
        return null;
      }
      IntPtr userToken;
      if (!Native.WTSQueryUserToken(sessionId, out userToken) || userToken == IntPtr.Zero)
      {
        reason = "WTSQueryUserToken failed, code " + Marshal.GetLastWin32Error();
        return null;
      }
      try
      {
        IntPtr duplicated;
        // CreateProcessAsUser 要求主令牌：实机（SYSTEM 定时任务探针）验证
        // 只有 TOKEN_ALL_ACCESS(0xF01FF) + TokenPrimary(1) +
        // SecurityIdentification(1) 能建进程；Impersonation(2) 返回 1346、
        // 仅 ASSIGN_PRIMARY|DUPLICATE 返回 5。
        if (!Native.DuplicateTokenEx(userToken, 0xF01FF, IntPtr.Zero, 1, 1, out duplicated) || duplicated == IntPtr.Zero)
        {
          reason = "DuplicateTokenEx failed, code " + Marshal.GetLastWin32Error();
          return null;
        }
        try
        {
          Native.STARTUPINFO startup = new Native.STARTUPINFO();
          startup.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
          // 不指定 lpDesktop：实机验证从 Session 0 指定 WinSta0\Default
          // 时子进程建好即死（不执行任何代码）；不指定时子进程随
          // 令牌落到控制台会话的活动桌面，采集/注入均正常。
          Native.PROCESS_INFORMATION info = new Native.PROCESS_INFORMATION();
          string commandLine = "\"" + exePath + "\"" + (string.IsNullOrEmpty(arguments) ? "" : " " + arguments);
          if (!Native.CreateProcessAsUser(
                duplicated, null, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0,
                IntPtr.Zero, null, ref startup, out info))
          {
            reason = "CreateProcessAsUser failed, code " + Marshal.GetLastWin32Error();
            return null;
          }
          Native.CloseHandle(info.hProcess);
          Native.CloseHandle(info.hThread);
          try { return Process.GetProcessById(info.dwProcessId); }
          catch { return null; }
        }
        finally
        {
          Native.CloseHandle(duplicated);
        }
      }
      finally
      {
        Native.CloseHandle(userToken);
      }
    }
  }

  /// <summary>
  /// 服务侧输入管道：按需拉起会话内助手并转发输入命令。
  /// 助手进程/管道任一断开即标记未就绪，下次发送时重新拉起（2 秒节流）。
  /// </summary>
  public sealed class InputPipeServer
  {
    private readonly string exePath;
    private readonly object gate = new object();
    private Process helperProcess;
    private NamedPipeServerStream server;
    private StreamWriter writer;
    private bool connected;
    private DateTime lastLaunchAttempt = DateTime.MinValue;

    public InputPipeServer(string exePath)
    {
      this.exePath = exePath ?? "";
    }

    public bool IsReady
    {
      get { lock (gate) { return connected && writer != null; } }
    }

    /// <summary>确保助手在线并可写；已在线直接返回 true，拉起失败返回 false（并给出原因）。</summary>
    public bool EnsureHelper(out string reason)
    {
      reason = "";
      lock (gate)
      {
        if (connected && writer != null && helperProcess != null && !helperProcess.HasExited) return true;
        DisconnectLocked();
        if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
        {
          reason = "service exe not found";
          return false;
        }
        if ((DateTime.Now - lastLaunchAttempt).TotalSeconds < 2) { reason = "throttled"; return false; }
        lastLaunchAttempt = DateTime.Now;
        Process process = SessionProcessLauncher.LaunchInConsoleSession(exePath, "--input-helper", out reason);
        if (process == null) return false;
        helperProcess = process;
        if (!WaitForHelperConnection())
        {
          reason = "input helper pipe connect timeout";
          DisconnectLocked();
          return false;
        }
        connected = true;
        return true;
      }
    }

    private bool WaitForHelperConnection()
    {
      try
      {
        server = CreatePipeServer();
        ManualResetEvent connectedEvent = new ManualResetEvent(false);
        ThreadStart start = delegate
        {
          try { server.WaitForConnection(); } catch { }
          connectedEvent.Set();
        };
        Thread thread = new Thread(start);
        thread.IsBackground = true;
        thread.Start();
        if (!connectedEvent.WaitOne(10000)) return false;
        writer = new StreamWriter(server, new UTF8Encoding(false));
        writer.AutoFlush = true;
        return true;
      }
      catch
      {
        return false;
      }
    }

    private NamedPipeServerStream CreatePipeServer()
    {
      PipeSecurity security = new PipeSecurity();
      SecurityIdentifier[] sids = new SecurityIdentifier[]
      {
        new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
        new SecurityIdentifier(WellKnownSidType.InteractiveSid, null),
        new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null),
      };
      foreach (SecurityIdentifier sid in sids)
      {
        security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
      }
      return new NamedPipeServerStream(
        InputHelper.PipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
        PipeOptions.None, 4096, 4096, security);
    }

    /// <summary>发送一条助手命令；未就绪或写失败返回 false。</summary>
    public bool Send(string jsonLine)
    {
      lock (gate)
      {
        if (!connected || writer == null) return false;
        try
        {
          writer.WriteLine(jsonLine);
          return true;
        }
        catch
        {
          DisconnectLocked();
          return false;
        }
      }
    }

    /// <summary>停止助手：先发 stop，超时后强杀进程。</summary>
    public void Stop()
    {
      lock (gate)
      {
        try { if (writer != null) writer.WriteLine("{\"t\":\"stop\"}"); } catch { }
        Process process = helperProcess;
        DisconnectLocked();
        if (process != null)
        {
          try
          {
            if (!process.HasExited && !process.WaitForExit(2000)) process.Kill();
          }
          catch { }
        }
      }
    }

    private void DisconnectLocked()
    {
      connected = false;
      try { if (writer != null) writer.Dispose(); } catch { }
      writer = null;
      try { if (server != null) server.Dispose(); } catch { }
      server = null;
    }
  }
}
