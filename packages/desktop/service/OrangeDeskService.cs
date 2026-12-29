// Orange Desk Windows 服务：登录前常驻、会话代理守护与安全桌面操作。
//
// 职责（第一阶段）：
//   1. 开机随系统启动（SYSTEM、Session 0），用户登录后自动拉起交互代理并保持存活；
//   2. 经命名管道向代理提供 SAS（Ctrl+Alt+Del）代发——SYSTEM 身份触达安全桌面更可靠；
//   3. 提供代理运行状态与控制台会话信息查询。
//
// 职责（登录前画面）：
//   4. capture-frame：GDI 显示级抓取物理屏幕（登录界面/UAC 安全桌面内容同样可见），
//      经管道返回 JPEG 帧；
//   5. --prelogin：以桌面设备身份直连信令服务并转发低帧率画面
//      （实现见 PreloginAgent.cs；生产配置 C:\ProgramData\OrangeDesk\service.json，默认关闭）。
//
// 编译：scripts/build-service.mjs 调用 .NET Framework 自带 csc.exe。
// 注意：in-box csc 仅支持 C# 5 语法（无字符串插值、无 ?.、无 out var）。
//
// 运行模式：
//   无参数            —— 由 SCM 以 Windows 服务启动；参数 --agent <路径> 指定代理程序。
//   --console         —— 普通权限调试模式：同样的管道服务与命令，不注册 SCM、不自动拉代理。
//   --console --watch —— 调试模式下也开启代理守护（需要权限才能成功，失败按结构化错误返回）。
//   --console --prelogin —— 登录前看画面调试模式：直连信令服务转发画面，不启动管道服务；
//                           可用 --signaling/--token/--group/--profiles/--config 传参。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace OrangeDesk.Service
{
  internal static class Program
  {
    private static void Main(string[] args)
    {
      bool consoleMode = false;
      bool watch = false;
      bool prelogin = false;
      bool inputHelper = false;
      bool captureHelper = false;
      string agentPath = "";
      string signalingUrl = "";
      string accessToken = "";
      string groupId = "";
      string profilesRoot = "";
      string configPath = "";
      string logPath = "";
      for (int i = 0; i < args.Length; i++)
      {
        if (args[i] == "--console") consoleMode = true;
        else if (args[i] == "--watch") watch = true;
        else if (args[i] == "--prelogin") prelogin = true;
        else if (args[i] == "--input-helper") inputHelper = true;
        else if (args[i] == "--capture-helper") captureHelper = true;
        else if (args[i] == "--agent" && i + 1 < args.Length) { agentPath = args[i + 1]; i++; }
        else if (args[i] == "--signaling" && i + 1 < args.Length) { signalingUrl = args[i + 1]; i++; }
        else if (args[i] == "--token" && i + 1 < args.Length) { accessToken = args[i + 1]; i++; }
        else if (args[i] == "--group" && i + 1 < args.Length) { groupId = args[i + 1]; i++; }
        else if (args[i] == "--profiles" && i + 1 < args.Length) { profilesRoot = args[i + 1]; i++; }
        else if (args[i] == "--config" && i + 1 < args.Length) { configPath = args[i + 1]; i++; }
        else if (args[i] == "--log" && i + 1 < args.Length) { logPath = args[i + 1]; i++; }
      }

      if (inputHelper)
      {
        // 会话内输入助手：由服务以控制台用户身份拉起，管道收命令注入。
        InputHelper.Run();
        return;
      }

      if (captureHelper)
      {
        // 会话内采集助手：Session 0 无法 BitBlt 用户会话显示表面，
        // 由服务以控制台用户身份拉起，管道回传 JPEG 帧。
        CaptureHelper.Run();
        return;
      }

      if (consoleMode && prelogin)
      {
        // 与 SCM 模式一致：SYSTEM 下建会话内进程需要特权启用。
        Native.EnablePrivilege("SeTcbPrivilege");
        Native.EnablePrivilege("SeAssignPrimaryTokenPrivilege");
        Native.EnablePrivilege("SeIncreaseQuotaPrivilege");
        // 登录前看画面调试模式：只跑信令代理，不启动管道服务。
        PreloginOptions options = PreloginConfig.Resolve(
          configPath, signalingUrl, accessToken, groupId, profilesRoot, logPath, false);
        if (options == null)
        {
          Console.WriteLine("PRELOGIN-ERROR 缺少信令地址：请用 --signaling <url> 或提供含 signalingUrl 的配置文件");
          return;
        }
        ServiceLog.Configure(options.LogPath);
        new PreloginCoordinator(options, null).Run();
        return;
      }

      if (consoleMode)
      {
        ServiceHost host = new ServiceHost(agentPath, watch);
        // stop 命令触发 Stopped 后进程干净退出，便于脚本化调试与验证。
        ManualResetEvent exitEvent = new ManualResetEvent(false);
        host.OnStopped = delegate { exitEvent.Set(); };
        host.Start();
        Console.WriteLine("ORANGEDESK-SERVICE console mode, pipe=orangedesk-svc");
        exitEvent.WaitOne();
        return;
      }

      ServiceBase.Run(new OrangeDeskService(agentPath));
    }
  }

  /// <summary>SCM 服务壳：生命周期全部委托给 ServiceHost。</summary>
  public class OrangeDeskService : ServiceBase
  {
    private ServiceHost host;
    private PreloginCoordinator prelogin;

    public OrangeDeskService(string agentPath)
    {
      this.ServiceName = "OrangeDeskService";
      this.CanStop = true;
      this.CanShutdown = true;
      this.AgentPath = agentPath;
    }

    public string AgentPath { get; set; }

    protected override void OnStart(string[] args)
    {
      // Session 0 服务的特权默认禁用：以控制台用户身份建进程
      // （CreateProcessAsUser + WinSta0\Default）需要 SeTcbPrivilege，
      // 否则实机返回 ERROR_PRIVILEGE_NOT_HELD (1346)。
      Native.EnablePrivilege("SeTcbPrivilege");
      Native.EnablePrivilege("SeAssignPrimaryTokenPrivilege");
      Native.EnablePrivilege("SeIncreaseQuotaPrivilege");
      // SCM 传入的 args 是 ImagePath 里 exe 之后的部分，重新解析 --agent。
      string path = this.AgentPath;
      for (int i = 0; i < args.Length; i++)
      {
        if (args[i] == "--agent" && i + 1 < args.Length) { path = args[i + 1]; i++; }
      }
      host = new ServiceHost(path, true);
      host.Start();
      // 登录前看画面：仅当 service.json 明确 enabled 时启动（默认关闭）。
      PreloginOptions options = PreloginConfig.Resolve("", "", "", "", "", "", true);
      if (options != null)
      {
        ServiceLog.Configure(options.LogPath);
        ServiceLog.Write("服务启动（SCM），登录前看画面已启用");
        prelogin = new PreloginCoordinator(options, delegate { return host.IsAgentRunning(); });
        Thread preloginThread = new Thread(new ThreadStart(delegate { prelogin.Run(); }));
        preloginThread.IsBackground = true;
        preloginThread.Start();
      }
    }

    protected override void OnStop()
    {
      ServiceLog.Write("服务停止");
      if (prelogin != null) prelogin.Stop();
      if (host != null) host.Stop();
    }

    protected override void OnShutdown()
    {
      OnStop();
    }
  }

  /// <summary>管道服务与代理守护的核心逻辑；服务与控制台调试模式共用。</summary>
  public class ServiceHost
  {
    public const string PipeName = "orangedesk-svc";
    public const string Version = "1.0.0";

    private readonly string agentPath;
    private readonly bool autoAgent;
    private volatile bool stopping;
    private Thread pipeThread;
    private System.Threading.Timer watchTimer;
    private DateTime lastLaunchAttempt = DateTime.MinValue;
    /// <summary>Stop() 完成后回调；控制台模式靠它退出主线程。</summary>
    public Action OnStopped;

    public ServiceHost(string agentPath, bool autoAgent)
    {
      this.agentPath = agentPath ?? "";
      this.autoAgent = autoAgent;
    }

    public void Start()
    {
      pipeThread = new Thread(PipeLoop);
      pipeThread.IsBackground = true;
      pipeThread.Start();
      if (autoAgent)
      {
        watchTimer = new System.Threading.Timer(AutoAgentTickCallback, null, 5000, 5000);
      }
    }

    public void Stop()
    {
      stopping = true;
      if (watchTimer != null) watchTimer.Dispose();
    }

    private void AutoAgentTickCallback(object state)
    {
      AutoAgentTick();
    }

    // ---- 管道服务 ----

    private void PipeLoop()
    {
      // 始终保有一个「正在等待连接」的管道实例：先建好下一个，再处理当前客户端，
      // 消除「客户端断开→重建实例」窗口期内的连接失败（ENOENT/EPERM）。
      NamedPipeServerStream current = TryCreatePipeServer();
      while (!stopping && current != null)
      {
        NamedPipeServerStream client = current;
        current = TryCreatePipeServer();
        try
        {
          client.WaitForConnection();
          HandleClient(client);
        }
        catch (Exception error)
        {
          Console.WriteLine("pipe error: " + error.Message);
          ServiceLog.Write("管道异常：" + error.Message);
        }
        finally
        {
          client.Dispose();
        }
      }
    }

    private NamedPipeServerStream TryCreatePipeServer()
    {
      try
      {
        return CreatePipeServer();
      }
      catch (Exception error)
      {
        Console.WriteLine("pipe create error: " + error.Message);
        ServiceLog.Write("管道创建失败：" + error.Message);
        return null;
      }
    }

    private NamedPipeServerStream CreatePipeServer()
    {
      // 管道只暴露本机 IPC，命令集为 ping/sas/agent-status/start-agent/stop/capture-frame。
      // 允许下列身份连接（均 FullControl）：
      //   - 当前进程用户（调试模式下即运行者本人）；
      //   - SYSTEM 与管理员（服务本体与维护）；
      //   - 交互登录用户与已认证用户（生产环境里代理以控制台用户身份连入）。
      // 任何本机已登录用户都能触发 SAS/拉起代理，属本地信任域内的可接受风险；
      // 管道不跨机、stop 在服务模式下被拒绝，攻击面有限。
      PipeSecurity security = new PipeSecurity();
      List<SecurityIdentifier> sids = new List<SecurityIdentifier>();
      sids.Add(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null));
      sids.Add(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null));
      sids.Add(new SecurityIdentifier(WellKnownSidType.InteractiveSid, null));
      sids.Add(new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null));
      try
      {
        WindowsIdentity current = WindowsIdentity.GetCurrent();
        if (current != null && current.Owner != null) sids.Add(current.Owner);
      }
      catch
      {
        // 取不到当前用户时其余身份仍可用。
      }
      foreach (SecurityIdentifier sid in sids)
      {
        security.AddAccessRule(
          new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
      }
      return new NamedPipeServerStream(
        PipeName,
        PipeDirection.InOut,
        8,
        PipeTransmissionMode.Byte,
        PipeOptions.None,
        4096,
        4096,
        security);
    }

    private void HandleClient(Stream stream)
    {
      JavaScriptSerializer json = new JavaScriptSerializer();
      // capture-frame 单帧响应可达数百 KB（base64 JPEG），放宽序列化长度上限。
      json.MaxJsonLength = 16 * 1024 * 1024;
      StreamReader reader = new StreamReader(stream, new UTF8Encoding(false));
      StreamWriter writer = new StreamWriter(stream, new UTF8Encoding(false));
      writer.AutoFlush = true;
      string line;
      while (!stopping && (line = reader.ReadLine()) != null)
      {
        string response;
        try
        {
          Dictionary<string, object> request = json.Deserialize<Dictionary<string, object>>(line);
          string cmd = request != null && request.ContainsKey("cmd") ? Convert.ToString(request["cmd"]) : "";
          response = json.Serialize(Dispatch(cmd, json));
        }
        catch (Exception error)
        {
          Dictionary<string, object> failed = new Dictionary<string, object>();
          failed["ok"] = false;
          failed["error"] = error.Message;
          response = json.Serialize(failed);
        }
        writer.WriteLine(response);
      }
    }

    private Dictionary<string, object> Dispatch(string cmd, JavaScriptSerializer json)
    {
      switch (cmd)
      {
        case "ping": return PingResult();
        case "sas": return SendSas();
        case "agent-status": return AgentStatus();
        case "start-agent": return StartAgent();
        case "stop": return StopCommand();
        case "capture-frame": return CaptureFrame();
        default:
          Dictionary<string, object> failed = new Dictionary<string, object>();
          failed["ok"] = false;
          failed["error"] = "unknown command: " + cmd;
          return failed;
      }
    }

    private Dictionary<string, object> PingResult()
    {
      Dictionary<string, object> result = Ok();
      result["service"] = true;
      result["version"] = Version;
      result["pid"] = Process.GetCurrentProcess().Id;
      uint sessionId = Native.WTSGetActiveConsoleSessionId();
      result["consoleSessionId"] = sessionId == 0xFFFFFFFF ? -1 : (int)sessionId;
      string consoleUser = "";
      int consoleState = -1;
      if (sessionId != 0xFFFFFFFF)
      {
        consoleUser = Native.SessionString(sessionId, Native.WTSUserName);
        consoleState = Native.SessionInt(sessionId, Native.WTSConnectState);
      }
      result["consoleUser"] = consoleUser;
      result["consoleState"] = consoleState;
      return result;
    }

    private Dictionary<string, object> SendSas()
    {
      try
      {
        if (Native.SendSAS(false)) return Ok();
        Dictionary<string, object> sasFailed = new Dictionary<string, object>();
        sasFailed["ok"] = false;
        sasFailed["error"] = "SendSAS failed, code " + Marshal.GetLastWin32Error();
        return sasFailed;
      }
      catch (Exception error)
      {
        Dictionary<string, object> failed = new Dictionary<string, object>();
        failed["ok"] = false;
        failed["error"] = error.Message;
        return failed;
      }
    }

    private Dictionary<string, object> AgentStatus()
    {
      Dictionary<string, object> result = Ok();
      int[] running = RunningAgentPids();
      result["running"] = running.Length > 0;
      result["pid"] = running.Length > 0 ? running[0] : -1;
      result["agentPath"] = agentPath;
      return result;
    }

    private Dictionary<string, object> StartAgent()
    {
      if (string.IsNullOrEmpty(agentPath) || !File.Exists(agentPath))
      {
        Dictionary<string, object> notConfigured = new Dictionary<string, object>();
        notConfigured["ok"] = false;
        notConfigured["error"] = "agent path not configured";
        return notConfigured;
      }
      string reason;
      if (LaunchAgent(agentPath, out reason))
      {
        Dictionary<string, object> result = Ok();
        result["started"] = true;
        return result;
      }
      Dictionary<string, object> failed = new Dictionary<string, object>();
      failed["ok"] = false;
      failed["error"] = reason;
      return failed;
    }

    private Dictionary<string, object> StopCommand()
    {
      // 服务模式下停止必须走 SCM，管道不提供自杀开关。
      Dictionary<string, object> result = Ok();
      result["stopping"] = true;
      stopping = true;
      if (watchTimer != null) watchTimer.Dispose();
      // 延迟触发退出回调：确保 stop 响应先写给客户端，进程再干净退出。
      if (OnStopped != null)
      {
        Action onStopped = OnStopped;
        System.Threading.ThreadPool.QueueUserWorkItem(
          delegate
          {
            Thread.Sleep(200);
            onStopped();
          });
      }
      return result;
    }

    // ---- 屏幕采集通道 ----

    /// <summary>单帧宽度上限；更宽的屏幕等比缩小后再编码（登录前预览无需原始分辨率，控制管道载荷）。</summary>
    private const int MaxFrameWidth = 1920;

    /// <summary>
    /// GDI 显示级抓取物理屏幕并返回单帧 JPEG。
    /// 采集核心在 ScreenCapture（与登录前信令代理共用）；本命令把采集异常转成结构化错误。
    /// 安全说明：该命令对能连入管道的身份等同一次本机截屏，与 SAS/拉起代理同属本地信任域；管道不跨机。
    /// </summary>
    private Dictionary<string, object> CaptureFrame()
    {
      try
      {
        CapturedFrame frame = ScreenCapture.CaptureJpeg(MaxFrameWidth, 80L);
        Dictionary<string, object> result = Ok();
        result["width"] = frame.Width;
        result["height"] = frame.Height;
        // 显式转 base64 字符串：JavaScriptSerializer 会把 byte[] 序列化为数字数组，载荷会膨胀数倍。
        result["jpeg"] = Convert.ToBase64String(frame.Jpeg);
        return result;
      }
      catch (Exception error)
      {
        return CaptureFailed(error.Message);
      }
    }

    /// <summary>桌面代理是否正在运行；登录前看画面据此让位。</summary>
    public bool IsAgentRunning()
    {
      return RunningAgentPids().Length > 0;
    }

    private static Dictionary<string, object> CaptureFailed(string error)
    {
      Dictionary<string, object> failed = new Dictionary<string, object>();
      failed["ok"] = false;
      failed["error"] = error;
      return failed;
    }

    // ---- 代理守护 ----

    private void AutoAgentTick()
    {
      try
      {
        if (string.IsNullOrEmpty(agentPath) || !File.Exists(agentPath)) return;
        if (RunningAgentPids().Length > 0) return;
        if (DateTime.Now - lastLaunchAttempt < TimeSpan.FromSeconds(15)) return;
        lastLaunchAttempt = DateTime.Now;
        string reason;
        LaunchAgent(agentPath, out reason);
      }
      catch
      {
        // 守护循环绝不允许抛出：失败等下一个周期重试。
      }
    }

    private int[] RunningAgentPids()
    {
      if (string.IsNullOrEmpty(agentPath)) return new int[0];
      string name = Path.GetFileNameWithoutExtension(agentPath);
      if (name.Length == 0) return new int[0];
      try
      {
        Process[] processes = Process.GetProcessesByName(name);
        int[] pids = new int[processes.Length];
        for (int i = 0; i < processes.Length; i++) pids[i] = processes[i].Id;
        return pids;
      }
      catch
      {
        return new int[0];
      }
    }

    /// <summary>在控制台用户会话里以该用户身份拉起代理（标准服务-代理模型）。</summary>
    private bool LaunchAgent(string path, out string reason)
    {
      reason = "";
      uint sessionId = Native.WTSGetActiveConsoleSessionId();
      if (sessionId == 0xFFFFFFFF)
      {
        reason = "no active console session";
        return false;
      }
      IntPtr userToken;
      if (!Native.WTSQueryUserToken(sessionId, out userToken) || userToken == IntPtr.Zero)
      {
        reason = "WTSQueryUserToken failed, code " + Marshal.GetLastWin32Error();
        return false;
      }
      try
      {
        IntPtr duplicated;
        // CreateProcessAsUser 要求主令牌：实机验证只有 TOKEN_ALL_ACCESS
        // (0xF01FF) + TokenPrimary(1) + SecurityIdentification(1) 能建进程。
        if (!Native.DuplicateTokenEx(userToken, 0xF01FF, IntPtr.Zero, 1, 1, out duplicated)
            || duplicated == IntPtr.Zero)
        {
          reason = "DuplicateTokenEx failed, code " + Marshal.GetLastWin32Error();
          return false;
        }
        try
        {
          Native.STARTUPINFO startup = new Native.STARTUPINFO();
          startup.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
          // 不指定 lpDesktop：实机验证从 Session 0 指定 WinSta0\Default
          // 时子进程建好即死；不指定时随令牌落到控制台会话活动桌面。
          Native.PROCESS_INFORMATION info = new Native.PROCESS_INFORMATION();
          string commandLine = "\"" + path + "\" --background";
          if (!Native.CreateProcessAsUser(
                duplicated, null, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0,
                IntPtr.Zero, null, ref startup, out info))
          {
            reason = "CreateProcessAsUser failed, code " + Marshal.GetLastWin32Error();
            return false;
          }
          Native.CloseHandle(info.hProcess);
          Native.CloseHandle(info.hThread);
          return true;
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

    private static Dictionary<string, object> Ok()
    {
      Dictionary<string, object> result = new Dictionary<string, object>();
      result["ok"] = true;
      return result;
    }
  }

  /// <summary>一次屏幕采集的结果：JPEG 字节流与帧尺寸。</summary>
  public sealed class CapturedFrame
  {
    public byte[] Jpeg;
    public int Width;
    public int Height;
  }

  /// <summary>
  /// GDI 显示级采集核心：管道 capture-frame 命令与登录前信令代理（PreloginAgent.cs）共用。
  /// CreateDC("DISPLAY") 读的是显示表面，与调用方所在会话无关：
  /// 服务在 Session 0 也能看到登录界面与 UAC 安全桌面——登录前画面通道的前提。
  /// 采集失败抛出带原因的异常，由调用方转成结构化错误或 relay-stop。
  /// </summary>
  public static class ScreenCapture
  {
    public static CapturedFrame CaptureJpeg(int maxWidth, long quality)
    {
      IntPtr screen = IntPtr.Zero;
      IntPtr memory = IntPtr.Zero;
      IntPtr bitmap = IntPtr.Zero;
      IntPtr previous = IntPtr.Zero;
      IntPtr bits = IntPtr.Zero;
      try
      {
        screen = Native.CreateDC("DISPLAY", null, null, IntPtr.Zero);
        if (screen == IntPtr.Zero)
        {
          throw new InvalidOperationException("CreateDC(DISPLAY) failed, code " + Marshal.GetLastWin32Error());
        }
        int width = Native.GetDeviceCaps(screen, Native.HORZRES);
        int height = Native.GetDeviceCaps(screen, Native.VERTRES);
        if (width <= 0 || height <= 0 || width > 8192 || height > 8192)
        {
          throw new InvalidOperationException("no usable display surface (" + width + "x" + height + ")");
        }
        Native.BITMAPINFO info = new Native.BITMAPINFO();
        info.bmiHeader.biSize = Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
        info.bmiHeader.biWidth = width;
        // 负高度 = top-down DIB：行序与屏幕一致，免翻转。
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = 0; // BI_RGB
        memory = Native.CreateCompatibleDC(screen);
        if (memory == IntPtr.Zero)
        {
          throw new InvalidOperationException("CreateCompatibleDC failed, code " + Marshal.GetLastWin32Error());
        }
        bitmap = Native.CreateDIBSection(screen, ref info, 0, out bits, IntPtr.Zero, 0);
        if (bitmap == IntPtr.Zero || bits == IntPtr.Zero)
        {
          throw new InvalidOperationException("CreateDIBSection failed, code " + Marshal.GetLastWin32Error());
        }
        previous = Native.SelectObject(memory, bitmap);
        if (!Native.BitBlt(memory, 0, 0, width, height, screen, 0, 0, Native.SRCCOPY))
        {
          throw new InvalidOperationException("BitBlt failed, code " + Marshal.GetLastWin32Error());
        }
        byte[] pixels = new byte[width * height * 4];
        Marshal.Copy(bits, pixels, 0, pixels.Length);
        using (Bitmap source = ToBitmap(pixels, width, height))
        using (Bitmap frame = DownscaleIfNeeded(source, maxWidth))
        {
          CapturedFrame result = new CapturedFrame();
          result.Width = frame.Width;
          result.Height = frame.Height;
          result.Jpeg = EncodeJpeg(frame, quality);
          return result;
        }
      }
      finally
      {
        // 逆序释放：先把原对象选回 DC，再删 DIB 段与两个 DC。
        if (memory != IntPtr.Zero && previous != IntPtr.Zero) Native.SelectObject(memory, previous);
        if (bitmap != IntPtr.Zero) Native.DeleteObject(bitmap);
        if (memory != IntPtr.Zero) Native.DeleteDC(memory);
        if (screen != IntPtr.Zero) Native.DeleteDC(screen);
      }
    }

    /// <summary>把 top-down 32 位 BGRA 像素拷贝为 GDI+ 位图（Format32bppRgb 忽略第四字节）。</summary>
    private static Bitmap ToBitmap(byte[] pixels, int width, int height)
    {
      Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
      Rectangle region = new Rectangle(0, 0, width, height);
      BitmapData data = bitmap.LockBits(region, ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
      try
      {
        Marshal.Copy(pixels, 0, data.Scan0, pixels.Length);
      }
      finally
      {
        bitmap.UnlockBits(data);
      }
      return bitmap;
    }

    /// <summary>宽超限等比缩小（高质量插值），未超限原样返回。</summary>
    private static Bitmap DownscaleIfNeeded(Bitmap source, int maxWidth)
    {
      if (source.Width <= maxWidth) return source;
      int targetWidth = maxWidth;
      int targetHeight = (int)Math.Round((double)source.Height * targetWidth / source.Width);
      Bitmap scaled = new Bitmap(targetWidth, targetHeight, PixelFormat.Format32bppRgb);
      using (Graphics graphics = Graphics.FromImage(scaled))
      {
        graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
        graphics.DrawImage(source, new Rectangle(0, 0, targetWidth, targetHeight));
      }
      return scaled;
    }

    private static byte[] EncodeJpeg(Bitmap bitmap, long quality)
    {
      ImageCodecInfo encoder = null;
      foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
      {
        if (codec.MimeType == "image/jpeg")
        {
          encoder = codec;
          break;
        }
      }
      if (encoder == null) throw new InvalidOperationException("JPEG encoder unavailable");
      using (EncoderParameters parameters = new EncoderParameters(1))
      {
        parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
        using (MemoryStream stream = new MemoryStream())
        {
          bitmap.Save(stream, encoder, parameters);
          return stream.ToArray();
        }
      }
    }
  }

  /// <summary>Win32 与 WTS/SAS 互操作；所有返回字符串的 API 显式 Unicode。</summary>
  internal static class Native
  {
    public const int WTSUserName = 5;
    public const int WTSConnectState = 9;

    // GDI 设备能力索引与光栅操作码（采集通道）。
    public const int HORZRES = 8;
    public const int VERTRES = 10;
    public const uint SRCCOPY = 0x00CC0020;

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFO
    {
      public int cb;
      public string lpReserved;
      public string lpDesktop;
      public string lpTitle;
      public int dwX;
      public int dwY;
      public int dwXSize;
      public int dwYSize;
      public int dwXCountChars;
      public int dwYCountChars;
      public int dwFillAttribute;
      public int dwFlags;
      public short wShowWindow;
      public short cbReserved2;
      public IntPtr lpReserved2;
      public IntPtr hStdInput;
      public IntPtr hStdOutput;
      public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
      public IntPtr hProcess;
      public IntPtr hThread;
      public int dwProcessId;
      public int dwThreadId;
    }

    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSQueryUserToken(uint sessionId, out IntPtr token);

    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool WTSQuerySessionInformationW(IntPtr server, uint sessionId, int level, out IntPtr buffer, out int bytes);

    [DllImport("wtsapi32.dll")]
    public static extern void WTSFreeMemory(IntPtr pointer);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool DuplicateTokenEx(IntPtr existingToken, int desiredAccess, IntPtr tokenAttributes, int impersonationLevel, int tokenType, out IntPtr newToken);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessAsUser(
      IntPtr token, string applicationName, string commandLine,
      IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles,
      int creationFlags, IntPtr environment, string currentDirectory,
      ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);

    [StructLayout(LayoutKind.Sequential)]
    public struct LUID
    {
      public uint LowPart;
      public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct LUID_AND_ATTRIBUTES
    {
      public LUID Luid;
      public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct TOKEN_PRIVILEGES
    {
      public uint PrivilegeCount;
      public LUID_AND_ATTRIBUTES Privileges;
    }

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool LookupPrivilegeValue(string systemName, string name, out LUID luid);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool AdjustTokenPrivileges(IntPtr tokenHandle, bool disableAll, ref TOKEN_PRIVILEGES newState, int bufferLength, IntPtr previousState, out int returnLength);

    /// <summary>启用当前进程令牌中的特权（失败静默：非 SYSTEM 环境不影响其它路径）。</summary>
    public static void EnablePrivilege(string name)
    {
      try
      {
        IntPtr token;
        if (!OpenProcessToken(new IntPtr(-1), 0x0020 | 0x0008, out token) || token == IntPtr.Zero)
        {
          return;
        }
        try
        {
          LUID luid;
          if (!LookupPrivilegeValue(null, name, out luid)) return;
          TOKEN_PRIVILEGES state = new TOKEN_PRIVILEGES();
          state.PrivilegeCount = 1;
          state.Privileges.Luid = luid;
          state.Privileges.Attributes = 0x00000002; // SE_PRIVILEGE_ENABLED
          int returnLength;
          AdjustTokenPrivileges(token, false, ref state, 0, IntPtr.Zero, out returnLength);
        }
        finally
        {
          CloseHandle(token);
        }
      }
      catch
      {
        // 特权启用失败不阻塞服务启动；建进程时按错误码降级。
      }
    }

    [DllImport("sas.dll", SetLastError = true)]
    public static extern bool SendSAS(bool asUser);

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFOHEADER
    {
      public int biSize;
      public int biWidth;
      public int biHeight;
      public short biPlanes;
      public short biBitCount;
      public int biCompression;
      public int biSizeImage;
      public int biXPelsPerMeter;
      public int biYPelsPerMeter;
      public int biClrUsed;
      public int biClrImportant;
    }

    /// <summary>32 位 BI_RGB 不需要颜色表，仅头部。</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFO
    {
      public BITMAPINFOHEADER bmiHeader;
    }

    [DllImport("gdi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateDC(string lpszDriver, string lpszDevice, string lpszOutput, IntPtr lpInitData);

    [DllImport("gdi32.dll")]
    public static extern int GetDeviceCaps(IntPtr hdc, int index);

    [DllImport("gdi32.dll")]
    public static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint usage, out IntPtr ppvBits, IntPtr hSection, uint offset);

    [DllImport("gdi32.dll")]
    public static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);

    [DllImport("gdi32.dll")]
    public static extern bool DeleteObject(IntPtr ho);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern bool BitBlt(IntPtr hdc, int x, int y, int width, int height, IntPtr hdcSrc, int x1, int y1, uint rop);

    public static string SessionString(uint sessionId, int level)
    {
      IntPtr buffer;
      int bytes;
      if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, level, out buffer, out bytes)) return "";
      try
      {
        return Marshal.PtrToStringUni(buffer) ?? "";
      }
      finally
      {
        WTSFreeMemory(buffer);
      }
    }

    public static int SessionInt(uint sessionId, int level)
    {
      IntPtr buffer;
      int bytes;
      if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, level, out buffer, out bytes) || bytes < 4) return -1;
      try
      {
        return Marshal.ReadInt32(buffer);
      }
      finally
      {
        WTSFreeMemory(buffer);
      }
    }

    // ---- 输入注入（会话内助手 InputHelper 使用；Session 0 进程无法
    //      直接 SendInput 到用户会话，必须在控制台会话内以用户身份运行）----

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
      public int dx;
      public int dy;
      public uint mouseData;
      public uint dwFlags;
      public uint time;
      public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
      public ushort wVk;
      public ushort wScan;
      public uint dwFlags;
      public uint time;
      public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
      [FieldOffset(0)] public MOUSEINPUT mi;
      [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
      public uint type;
      public INPUTUNION U;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint count, INPUT[] inputs, int size);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    public static extern short VkKeyScanW(char ch);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetThreadDesktop(IntPtr hDesktop);

    [DllImport("kernel32.dll")]
    public static extern int GetCurrentThreadId();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetThreadDesktop(int id);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool GetUserObjectInformationW(IntPtr h, int index, IntPtr pv, int len, out int required);
  }
}
