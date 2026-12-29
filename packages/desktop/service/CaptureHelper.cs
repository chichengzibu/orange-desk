// 登录前/锁屏画面采集助手：运行在控制台会话内（用户身份），GDI 采集
// 物理屏幕后经命名管道把 JPEG 帧回传给 SYSTEM 服务。
//
// 为什么需要助手：SYSTEM 服务运行在 Session 0，BitBlt 读不到用户
// 会话的显示表面（实机验证：BitBlt failed, code 6）。必须以控制台
// 用户令牌（WTSQueryUserToken + CreateProcessAsUser）拉起本进程，
// 在用户桌面上采集，与输入助手 InputHelper 同一套拉起模型。
//
// 协议：命名管道 orangedesk-capture，UTF-8 JSON 行：
//   {t:"capture",w,q} -> {t:"frame",data,width,height} | {t:"error",message}
//   {t:"ping"} -> PONG；{t:"stop"} -> 退出。
// 编译：与 OrangeDeskService.cs 同属一个程序集（scripts/build-service.mjs）。
// 注意：in-box csc 仅支持 C# 5 语法（无字符串插值、无 ?.、无 out var）。
using System;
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
  /// <summary>会话内采集助手：管道收采集请求、GDI 采集、回传 JPEG。</summary>
  public static class CaptureHelper
  {
    public const string PipeName = "orangedesk-capture";

    public static void Run()
    {
      try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
      try { Native.SetProcessDPIAware(); } catch { }
      Log("采集助手启动，等待服务管道 " + PipeName);
      NamedPipeClientStream client = ConnectPipe();
      if (client == null)
      {
        Log("采集助手连接服务管道超时，退出");
        return;
      }
      try
      {
        StreamReader reader = new StreamReader(client, new UTF8Encoding(false));
        StreamWriter writer = new StreamWriter(client, new UTF8Encoding(false));
        writer.AutoFlush = true;
        JavaScriptSerializer json = new JavaScriptSerializer();
        string line;
        while ((line = reader.ReadLine()) != null)
        {
          try
          {
            System.Collections.Generic.Dictionary<string, object> request =
              json.Deserialize<System.Collections.Generic.Dictionary<string, object>>(line);
            if (request == null) continue;
            string type = Str(request, "t");
            if (type == "ping") { writer.WriteLine("PONG"); continue; }
            if (type == "stop") { Log("采集助手收到 stop，退出"); return; }
            if (type != "capture") continue;
            try
            {
              CapturedFrame frame = ScreenCapture.CaptureJpeg(Int(request, "w"), Int(request, "q"));
              System.Collections.Generic.Dictionary<string, object> reply =
                new System.Collections.Generic.Dictionary<string, object>();
              reply["t"] = "frame";
              reply["data"] = Convert.ToBase64String(frame.Jpeg);
              reply["width"] = frame.Width;
              reply["height"] = frame.Height;
              writer.WriteLine(json.Serialize(reply));
            }
            catch (Exception error)
            {
              System.Collections.Generic.Dictionary<string, object> reply =
                new System.Collections.Generic.Dictionary<string, object>();
              reply["t"] = "error";
              reply["message"] = error.Message;
              writer.WriteLine(json.Serialize(reply));
            }
          }
          catch
          {
            // 畸形请求不影响助手存活。
          }
        }
        Log("采集助手管道断开，退出");
      }
      catch (Exception error)
      {
        Log("采集助手异常退出：" + error.Message);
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
        string path = Path.Combine(dir, "capture-helper.log");
        try
        {
          if (new FileInfo(path).Length > 1024 * 1024) File.Delete(path);
        }
        catch { }
        File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, new UTF8Encoding(false));
      }
      catch
      {
        // 日志写不进不影响采集。
      }
    }

    private static string Str(System.Collections.Generic.Dictionary<string, object> record, string key)
    {
      object value;
      return record.TryGetValue(key, out value) && value != null ? Convert.ToString(value) : "";
    }

    private static int Int(System.Collections.Generic.Dictionary<string, object> record, string key)
    {
      object value;
      return record.TryGetValue(key, out value) && value != null ? Convert.ToInt32(value) : 0;
    }
  }

  /// <summary>
  /// 服务侧采集管道：按需拉起会话内采集助手并取帧。
  /// 助手/管道任一断开即标记未就绪，下次取帧时重新拉起（2 秒节流）。
  /// </summary>
  public sealed class CapturePipeServer
  {
    private readonly string exePath;
    private readonly object gate = new object();
    private Process helperProcess;
    private NamedPipeServerStream server;
    private StreamWriter writer;
    private StreamReader reader;
    private Thread waitThread;
    private bool connected;
    private DateTime lastLaunchAttempt = DateTime.MinValue;

    public CapturePipeServer(string exePath)
    {
      this.exePath = exePath ?? "";
    }

    public bool IsReady
    {
      get { lock (gate) { return connected && writer != null && reader != null; } }
    }

    /// <summary>取一帧；助手未就绪时按需拉起，失败抛异常由调用方降级。</summary>
    public CapturedFrame Capture(int maxWidth, long quality)
    {
      lock (gate)
      {
        if (!IsReady)
        {
          string reason;
          if (!EnsureHelper(out reason)) throw new InvalidOperationException("capture helper unavailable: " + reason);
        }
        System.Collections.Generic.Dictionary<string, object> request =
          new System.Collections.Generic.Dictionary<string, object>();
        request["t"] = "capture";
        request["w"] = maxWidth;
        request["q"] = quality;
        writer.WriteLine(new JavaScriptSerializer().Serialize(request));
        string line = reader.ReadLine();
        if (line == null)
        {
          DisconnectLocked();
          throw new InvalidOperationException("capture helper pipe closed");
        }
        System.Collections.Generic.Dictionary<string, object> reply =
          new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, object>>(line);
        if (reply == null || Str(reply, "t") == "error")
        {
          throw new InvalidOperationException("capture helper error: " + Str(reply, "message"));
        }
        CapturedFrame frame = new CapturedFrame();
        frame.Jpeg = Convert.FromBase64String(Str(reply, "data"));
        frame.Width = Int(reply, "width");
        frame.Height = Int(reply, "height");
        return frame;
      }
    }

    private bool EnsureHelper(out string reason)
    {
      reason = "";
      if (connected && writer != null && reader != null && helperProcess != null && !helperProcess.HasExited) return true;
      DisconnectLocked();
      if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
      {
        reason = "service exe not found";
        return false;
      }
      if ((DateTime.Now - lastLaunchAttempt).TotalSeconds < 2) { reason = "throttled"; return false; }
      lastLaunchAttempt = DateTime.Now;
      Process process = SessionProcessLauncher.LaunchInConsoleSession(exePath, "--capture-helper", out reason);
      if (process == null) return false;
      helperProcess = process;
      if (!WaitForHelperConnection())
      {
        reason = "capture helper pipe connect timeout";
        DisconnectLocked();
        return false;
      }
      connected = true;
      return true;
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
        waitThread = new Thread(start);
        waitThread.IsBackground = true;
        waitThread.Start();
        if (!connectedEvent.WaitOne(10000)) return false;
        writer = new StreamWriter(server, new UTF8Encoding(false));
        writer.AutoFlush = true;
        reader = new StreamReader(server, new UTF8Encoding(false));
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
        CaptureHelper.PipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
        PipeOptions.None, 65536, 65536, security);
    }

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
      try { if (reader != null) reader.Dispose(); } catch { }
      reader = null;
      try { if (server != null) server.Dispose(); } catch { }
      server = null;
      // 等待线程可能仍阻塞在 WaitForConnection：不 join 的话实例
      // 名仍被占用，下次 CreatePipeServer 报 ERROR_PIPE_BUSY (231)。
      Thread thread = waitThread;
      waitThread = null;
      if (thread != null && thread.IsAlive) thread.Join(2000);
    }

    private static string Str(System.Collections.Generic.Dictionary<string, object> record, string key)
    {
      object value;
      return record != null && record.TryGetValue(key, out value) && value != null ? Convert.ToString(value) : "";
    }

    private static int Int(System.Collections.Generic.Dictionary<string, object> record, string key)
    {
      object value;
      return record != null && record.TryGetValue(key, out value) && value != null ? Convert.ToInt32(value) : 0;
    }
  }
}
