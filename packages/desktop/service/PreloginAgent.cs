// 登录前看画面代理：用户未登录时，服务以桌面客户端的设备身份直连信令服务，
// 让控制端看到登录界面 / 锁屏画面（仅看画面）。
//
// 设计要点：
//   1. 与桌面代理复用同一 deviceId：用户登录、代理拉起并注册后，信令服务会以
//      4001 踢掉本连接，本代理立即让位、不抢回注册；服务模式下等代理退出
//      （用户注销）后再恢复看画面。
//   2. 无人值守鉴权复刻桌面端 AccessGuard 语义：HMAC-SHA256 会话绑定证明、
//      连续失败 5 次锁定 5 分钟、sessionId 防重放（重放不计入失败次数）；
//      密钥从本机 access.json 读取，永不经信令服务传输。
//   3. 仅接受 unattended 模式的邀请；会话建立且控制端发 relay-start 后，
//      以 GDI 采集低帧率发帧。放行的控制消息是 SAS（kind:'sas'，服务以 SYSTEM
//      身份经 sas.dll!SendSAS 代发 Ctrl+Alt+Del）、键鼠输入（kind:'input'，服务
//      以控制台用户身份拉起 InputHelper 助手，切到输入桌面后 SendInput，锁屏/
//      登录界面可操作）与画质档位（kind:'quality-set'，复用会话页画质下拉的
//      同一条消息，服务映射为保守采集参数热生效）；文件/剪贴板仍忽略。
//
// 编译：与 OrangeDeskService.cs 同属一个程序集（scripts/build-service.mjs），
// 需引用 System.Net.Http.dll（ClientWebSocket）。
// 注意：in-box csc 仅支持 C# 5 语法（无字符串插值、无 ?.、无 out var）。
using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace OrangeDesk.Service
{
  /// <summary>登录前看画面的运行参数；来自命令行参数或 service.json。</summary>
  public sealed class PreloginOptions
  {
    /// <summary>信令服务地址（ws://host:port）；为空表示未配置。</summary>
    public string SignalingUrl = "";
    /// <summary>共享接入令牌；空表示信令服务未开启鉴权。</summary>
    public string AccessToken = "";
    /// <summary>设备组标识；空表示默认组。</summary>
    public string GroupId = "";
    /// <summary>扫描身份文件的用户配置根目录；默认 %SystemDrive%\Users。</summary>
    public string ProfilesRoot = "";
    /// <summary>帧宽度上限，更宽的屏幕等比缩小后再编码（带宽考量）。</summary>
    public int MaxFrameWidth = 1280;
    /// <summary>JPEG 质量（1-100）；登录前预览低于常规远控通路。</summary>
    public long Quality = 65;
    /// <summary>帧率上限（帧/秒）。</summary>
    public int MaxFps = 3;
    /// <summary>事件日志文件路径（可选）；SCM 模式无控制台，可诊断性依赖此文件。</summary>
    public string LogPath = "";
  }

  /// <summary>从用户配置目录读出的设备身份与无人值守凭据。</summary>
  public sealed class PreloginIdentity
  {
    public string DeviceId = "";
    public string DeviceName = "";
    /// <summary>身份文件所在 userData 目录（含 identity.json / access.json）。</summary>
    public string UserDataDir = "";
    /// <summary>无人值守访问是否启用（access.json enabled 且有合法 32 字节密钥）。</summary>
    public bool UnattendedEnabled = false;
    /// <summary>32 字节共享密钥；未启用时为 null。</summary>
    public byte[] AccessKey = null;
  }

  /// <summary>
  /// 扫描各用户配置目录下的 AppData\Roaming，寻找桌面客户端写入的
  /// identity.json + access.json。userData 目录名取决于 productName、并不固定，
  /// 故遍历一级子目录并取 identity.json 写入时间最新的一份。
  /// SYSTEM 可读全部用户配置；普通权限运行只能读到自己，目录读失败即跳过。
  /// </summary>
  public static class ProfileIdentityScanner
  {
    public static PreloginIdentity Scan(string profilesRoot)
    {
      string root = profilesRoot;
      if (string.IsNullOrEmpty(root))
      {
        root = (Environment.GetEnvironmentVariable("SystemDrive") ?? "C:") + "\\Users";
      }
      string[] profiles;
      try
      {
        if (!Directory.Exists(root)) return null;
        profiles = Directory.GetDirectories(root);
      }
      catch
      {
        return null;
      }
      PreloginIdentity best = null;
      DateTime bestTime = DateTime.MinValue;
      foreach (string profile in profiles)
      {
        string[] candidates;
        try
        {
          candidates = Directory.GetDirectories(Path.Combine(profile, "AppData", "Roaming"));
        }
        catch
        {
          continue;
        }
        foreach (string dir in candidates)
        {
          // 真实 Electron userData 可能是两层嵌套
          // （%APPDATA%\@orangedesk\desktop\identity.json），只查一级
          // 会在真实安装上永远找不到身份文件；故同时查目录本身与
          // 其一级子目录（深度上限 1，避免扫进 Cache 等大目录）。
          foreach (string foundDir in SelfAndSubdirs(dir))
          {
            PreloginIdentity identity = TryLoadIdentity(foundDir);
            if (identity == null) continue;
            DateTime written;
            try
            {
              written = File.GetLastWriteTimeUtc(Path.Combine(foundDir, "identity.json"));
            }
            catch
            {
              written = DateTime.MinValue;
            }
            if (best != null && written <= bestTime) continue;
            bestTime = written;
            best = identity;
          }
        }
      }
      return best;
    }

    /// <summary>目录本身加其一级子目录（读目录失败只返回自身）。</summary>
    private static IEnumerable<string> SelfAndSubdirs(string dir)
    {
      yield return dir;
      string[] subdirs;
      try { subdirs = Directory.GetDirectories(dir); }
      catch { yield break; }
      foreach (string subdir in subdirs) yield return subdir;
    }

    private static PreloginIdentity TryLoadIdentity(string userDataDir)
    {
      try
      {
        string identityPath = Path.Combine(userDataDir, "identity.json");
        if (!File.Exists(identityPath)) return null;
        JavaScriptSerializer json = new JavaScriptSerializer();
        Dictionary<string, object> identity =
          json.Deserialize<Dictionary<string, object>>(File.ReadAllText(identityPath));
        if (identity == null) return null;
        object idValue;
        object nameValue;
        if (!identity.TryGetValue("id", out idValue) || !(idValue is string)) return null;
        string deviceId = ((string)idValue).Trim();
        if (deviceId.Length == 0) return null;
        if (!identity.TryGetValue("name", out nameValue) || !(nameValue is string)) return null;
        PreloginIdentity result = new PreloginIdentity();
        result.DeviceId = deviceId;
        string name = ((string)nameValue).Trim();
        // 信令服务要求设备名 trim 后 1-32 字符；越界时退回设备 id（必为非空短串）。
        result.DeviceName = name.Length >= 1 && name.Length <= 32 ? name : deviceId;
        result.UserDataDir = userDataDir;
        LoadAccess(json, userDataDir, result);
        return result;
      }
      catch
      {
        return null;
      }
    }

    private static void LoadAccess(JavaScriptSerializer json, string userDataDir, PreloginIdentity result)
    {
      try
      {
        string accessPath = Path.Combine(userDataDir, "access.json");
        if (!File.Exists(accessPath)) return;
        Dictionary<string, object> access =
          json.Deserialize<Dictionary<string, object>>(File.ReadAllText(accessPath));
        if (access == null) return;
        object enabledValue;
        if (!access.TryGetValue("enabled", out enabledValue) || !(enabledValue is bool)) return;
        if (!(bool)enabledValue) return;
        object keyValue;
        if (!access.TryGetValue("key", out keyValue) || !(keyValue is string)) return;
        byte[] key = Convert.FromBase64String((string)keyValue);
        if (key.Length != 32) return;
        result.UnattendedEnabled = true;
        result.AccessKey = key;
      }
      catch
      {
        // 凭据文件损坏或不可读时按未启用处理，邀请一律拒绝。
      }
    }
  }

  /// <summary>
  /// 桌面端 AccessGuard 的 C# 复刻：校验会话绑定的 HMAC-SHA256 证明，
  /// 连续失败 5 次锁定 5 分钟，记录已消费的 sessionId 防重放。
  /// 证明消息格式必须与 packages/shared 的 access-crypto 保持一致：
  /// "orangedesk:unattended:v1|sessionId|hostId|controllerId"。
  /// </summary>
  public sealed class AccessVerifier
  {
    private const string ProofContext = "orangedesk:unattended:v1";
    private const int MaxFailures = 5;
    private const int ReplayCapacity = 512;
    private static readonly TimeSpan Lockout = TimeSpan.FromMinutes(5);

    private readonly object gate = new object();
    private readonly HashSet<string> used = new HashSet<string>();
    private readonly LinkedList<string> usedOrder = new LinkedList<string>();
    private byte[] key;
    private int failures;
    private DateTime lockedUntil = DateTime.MinValue;

    /// <summary>装载或清除共享密钥；更换密钥会重置失败计数与重放记录。</summary>
    public void SetKey(byte[] accessKey)
    {
      lock (gate)
      {
        key = accessKey;
        failures = 0;
        lockedUntil = DateTime.MinValue;
        used.Clear();
        usedOrder.Clear();
      }
    }

    /// <summary>校验证明；返回 ok / disabled / locked / replayed / invalid-proof。</summary>
    public string Verify(string sessionId, string hostId, string controllerId, string proof)
    {
      lock (gate)
      {
        if (key == null) return "disabled";
        if (DateTime.UtcNow < lockedUntil) return "locked";
        if (!ConstantTimeEqual(ComputeProof(sessionId, hostId, controllerId), proof ?? ""))
        {
          failures += 1;
          if (failures >= MaxFailures)
          {
            failures = 0;
            lockedUntil = DateTime.UtcNow + Lockout;
          }
          return "invalid-proof";
        }
        if (used.Contains(sessionId)) return "replayed";
        failures = 0;
        Consume(sessionId);
        return "ok";
      }
    }

    private string ComputeProof(string sessionId, string hostId, string controllerId)
    {
      string message = ProofContext + "|" + sessionId + "|" + hostId + "|" + controllerId;
      using (HMACSHA256 hmac = new HMACSHA256(key))
      {
        return Convert.ToBase64String(hmac.ComputeHash(Encoding.UTF8.GetBytes(message)));
      }
    }

    private static bool ConstantTimeEqual(string left, string right)
    {
      if (left.Length != right.Length) return false;
      int difference = 0;
      for (int index = 0; index < left.Length; index += 1)
      {
        difference |= left[index] ^ right[index];
      }
      return difference == 0;
    }

    private void Consume(string sessionId)
    {
      used.Add(sessionId);
      usedOrder.AddLast(sessionId);
      while (usedOrder.Count > ReplayCapacity)
      {
        string oldest = usedOrder.First.Value;
        usedOrder.RemoveFirst();
        used.Remove(oldest);
      }
    }
  }

  /// <summary>配置解析：命令行参数优先，缺省读 service.json（安装脚本写入）。</summary>
  public static class PreloginConfig
  {
    /// <summary>服务配置文件默认位置；install-service.ps1 -EnablePrelogin 写入。</summary>
    public const string DefaultConfigPath = "C:\\ProgramData\\OrangeDesk\\service.json";

    /// <summary>
    /// 解析配置；返回 null 表示不可用。requireEnabled 用于 SCM 模式
    /// （service.json 必须 enabled=true）；控制台 --prelogin 属显式开启，
    /// 只要求解析出信令地址。
    /// </summary>
    public static PreloginOptions Resolve(
      string configPath, string signalingUrl, string accessToken,
      string groupId, string profilesRoot, string logPath, bool requireEnabled)
    {
      PreloginOptions options = new PreloginOptions();
      bool haveSource = false;
      string path = configPath.Length > 0 ? configPath : DefaultConfigPath;
      try
      {
        if (File.Exists(path))
        {
          JavaScriptSerializer json = new JavaScriptSerializer();
          Dictionary<string, object> config =
            json.Deserialize<Dictionary<string, object>>(File.ReadAllText(path));
          if (config != null)
          {
            haveSource = true;
            options.SignalingUrl = ConfigString(config, "signalingUrl");
            options.AccessToken = ConfigString(config, "accessToken");
            options.GroupId = ConfigString(config, "groupId");
            options.ProfilesRoot = ConfigString(config, "profilesRoot");
            options.LogPath = ConfigString(config, "logPath");
            // 可选画质/帧率调优：非法值忽略，保持默认（带宽与 Session 0 渲染成本考量）。
            int frameWidth;
            if (int.TryParse(ConfigString(config, "maxFrameWidth"), out frameWidth) && frameWidth > 0)
            {
              options.MaxFrameWidth = frameWidth;
            }
            long quality;
            if (long.TryParse(ConfigString(config, "quality"), out quality) && quality >= 1 && quality <= 100)
            {
              options.Quality = quality;
            }
            int maxFps;
            if (int.TryParse(ConfigString(config, "maxFps"), out maxFps) && maxFps > 0)
            {
              options.MaxFps = maxFps;
            }
            object enabled;
            bool enabledValue = config.TryGetValue("enabled", out enabled) && enabled is bool && (bool)enabled;
            if (requireEnabled && !enabledValue) return null;
          }
        }
      }
      catch
      {
        // 配置文件损坏按未配置处理。
      }
      if (signalingUrl.Length > 0) { options.SignalingUrl = signalingUrl; haveSource = true; }
      if (accessToken.Length > 0) options.AccessToken = accessToken;
      if (groupId.Length > 0) options.GroupId = groupId;
      if (profilesRoot.Length > 0) options.ProfilesRoot = profilesRoot;
      if (logPath.Length > 0) options.LogPath = logPath;
      if (!haveSource || options.SignalingUrl.Length == 0) return null;
      return options;
    }

    private static string ConfigString(Dictionary<string, object> config, string key)
    {
      object value;
      if (!config.TryGetValue(key, out value) || value == null) return "";
      return Convert.ToString(value);
    }
  }

  /// <summary>
  /// 登录前看画面协调器：注册为设备、接受无人值守邀请、会话内发帧。
  /// Run() 阻塞，直到 Stop() 或永久退出（令牌无效 / 控制台模式被代理接管）。
  /// </summary>
  public sealed class PreloginCoordinator
  {
    private const int CloseCodeReplaced = 4001;
    private const int CloseCodeBadToken = 4401;
    private const int ReconnectBackoffSeconds = 5;
    private const int MaxBackoffSeconds = 30;
    private const int PingIntervalMs = 20000;

    private readonly PreloginOptions options;
    private readonly Func<bool> agentRunning;
    private readonly AccessVerifier access = new AccessVerifier();
    private readonly object sendGate = new object();
    /// <summary>会话内输入助手管道；首次收到 input 时按需拉起。</summary>
    private readonly InputPipeServer inputChannel;
    /// <summary>会话内采集助手管道；直接采集失败（Session 0）时按需拉起。</summary>
    private readonly CapturePipeServer captureChannel;
    private bool captureHelperMode;
    private volatile bool stopping;
    private ClientWebSocket activeSocket;
    private string deviceId = "";
    private Thread captureThread;
    private string activeSessionId;
    private string activeControllerId;
    private bool inputFailureLogged;

    /// <summary>agentRunning 为服务模式下「桌面代理是否在线」的探测；控制台模式传 null。</summary>
    public PreloginCoordinator(PreloginOptions options, Func<bool> agentRunning)
    {
      this.options = options;
      this.agentRunning = agentRunning;
      this.inputChannel = new InputPipeServer(
        System.Reflection.Assembly.GetExecutingAssembly().Location);
      this.captureChannel = new CapturePipeServer(
        System.Reflection.Assembly.GetExecutingAssembly().Location);
    }

    public void Stop()
    {
      stopping = true;
      try { inputChannel.Stop(); } catch { }
      try { captureChannel.Stop(); } catch { }
      ClientWebSocket socket = activeSocket;
      if (socket != null)
      {
        try { socket.Abort(); } catch { }
      }
    }

    public void Run()
    {
      Log("启动（看画面 + SAS 代发 + 键鼠注入助手）");
      PreloginIdentity identity = WaitForIdentity();
      if (identity == null || stopping) return;
      deviceId = identity.DeviceId;
      Log("设备身份：" + identity.DeviceName + " (" + identity.DeviceId + ")");
      if (identity.UnattendedEnabled)
      {
        access.SetKey(identity.AccessKey);
        Log("无人值守访问已启用，接受 unattended 邀请");
      }
      else
      {
        Log("无人值守访问未启用，邀请将被拒绝");
      }

      int backoffSeconds = ReconnectBackoffSeconds;
      while (!stopping)
      {
        if (agentRunning != null && agentRunning())
        {
          // 桌面代理在线：让位，周期复查（代理退出后自动恢复看画面）。
          if (InterruptibleSleep(30000)) return;
          continue;
        }
        string outcome;
        try
        {
          outcome = ServeConnection(identity);
        }
        catch (Exception error)
        {
          if (stopping) return;
          Log("连接异常：" + error.Message);
          outcome = "retry";
        }
        if (stopping) return;
        if (outcome == "token")
        {
          Log("接入令牌无效，登录前看画面已终止；请检查服务配置");
          return;
        }
        if (outcome == "replaced")
        {
          Log("设备注册被桌面代理接管");
          if (agentRunning == null)
          {
            Log("控制台模式无法观察代理状态，登录前看画面退出");
            return;
          }
          continue;
        }
        if (InterruptibleSleep(backoffSeconds * 1000)) return;
        backoffSeconds = Math.Min(backoffSeconds * 2, MaxBackoffSeconds);
      }
    }

    /// <summary>等待身份文件出现（用户首次登录桌面客户端后才会生成）。</summary>
    private PreloginIdentity WaitForIdentity()
    {
      while (!stopping)
      {
        PreloginIdentity identity = ProfileIdentityScanner.Scan(options.ProfilesRoot);
        if (identity != null) return identity;
        Log("未找到桌面客户端身份文件，30 秒后重扫");
        if (InterruptibleSleep(30000)) return null;
      }
      return null;
    }

    /// <summary>建立一条连接并服务到断开；返回 retry / replaced / token。</summary>
    private string ServeConnection(PreloginIdentity identity)
    {
      ClientWebSocket socket = new ClientWebSocket();
      try
      {
        socket.ConnectAsync(new Uri(options.SignalingUrl), CancellationToken.None)
          .GetAwaiter().GetResult();
      }
      catch (Exception error)
      {
        Log("信令服务连接失败：" + error.Message);
        return "retry";
      }
      activeSocket = socket;
      System.Threading.Timer pingTimer = new System.Threading.Timer(
        delegate { TrySendPing(); }, null, PingIntervalMs, PingIntervalMs);
      try
      {
        if (!Send(BuildHello(identity))) return "retry";
        while (!stopping)
        {
          string raw = ReceiveText(socket);
          if (raw == null) return DescribeClose(socket);
          Dispatch(raw);
        }
      }
      catch (Exception error)
      {
        if (!stopping) Log("连接中断：" + error.Message);
      }
      finally
      {
        pingTimer.Dispose();
        EndSession("");
        if (activeSocket == socket) activeSocket = null;
        try { socket.Dispose(); } catch { }
      }
      return "retry";
    }

    private static string DescribeClose(ClientWebSocket socket)
    {
      WebSocketCloseStatus? code = socket.CloseStatus;
      if (code.HasValue && (int)code.Value == CloseCodeReplaced)
      {
        Log("注册被取代：同设备 id 的桌面代理已上线");
        return "replaced";
      }
      if (code.HasValue && (int)code.Value == CloseCodeBadToken)
      {
        Log("接入令牌无效（4401）");
        return "token";
      }
      Log("与信令服务断开，稍后重连");
      return "retry";
    }

    private void Dispatch(string raw)
    {
      Dictionary<string, object> message;
      try
      {
        JavaScriptSerializer json = new JavaScriptSerializer();
        message = json.Deserialize<Dictionary<string, object>>(raw);
      }
      catch
      {
        return;
      }
      if (message == null) return;
      string type = MessageString(message, "type");
      Dictionary<string, object> payload = MessagePayload(message);
      if (type == "hello-ack") Log("设备注册成功");
      else if (type == "session-invite") HandleInvite(payload);
      else if (type == "relay-start") HandleRelayStart(payload);
      else if (type == "relay-stop") EndSession(MessageString(payload, "sessionId"));
      else if (type == "session-end") EndSession(MessageString(payload, "sessionId"));
      else if (type == "session-cancel") EndSession(MessageString(payload, "sessionId"));
      else if (type == "relay-data") HandleRelayData(payload);
      else if (type == "error") Log("信令服务错误：" + MessageString(payload, "message"));
      // 其余类型（device-list/device-update/pong/signal-*/session-key 等）登录前模式不消费。
    }

    /// <summary>
    /// 数据通道控制消息：登录前模式放行 SAS、键鼠输入与画质档位（quality-set），其余忽略。
    /// 控制端无 ECDH 时 SecureChannel 会以明文发送（与 relay-frame 明文兜底一致），
    /// 因此这里的 message 即明文 DataChannelMessage；sealed 信封无法在本端解开，忽略。
    /// </summary>
    private void HandleRelayData(Dictionary<string, object> payload)
    {
      string sessionId = MessageString(payload, "sessionId");
      if (sessionId.Length == 0 || sessionId != activeSessionId) return;
      object messageValue;
      if (!payload.TryGetValue("message", out messageValue)) return;
      Dictionary<string, object> message = messageValue as Dictionary<string, object>;
      if (message == null) return;
      string kind = MessageString(message, "kind");
      if (kind == "sas")
      {
        try
        {
          bool ok = Native.SendSAS(false);
          Log(ok ? "SAS 代发成功" : "SAS 代发失败，code " + System.Runtime.InteropServices.Marshal.GetLastWin32Error());
        }
        catch (Exception error)
        {
          Log("SAS 代发异常：" + error.Message);
        }
        return;
      }
      if (kind == "input") { HandleInput(message); return; }
      if (kind == "quality-set") ApplyQualityProfile(MessageString(message, "profile"));
    }

    /// <summary>
    /// 键鼠输入：翻译为助手命令并经管道转发。助手未就绪时按需拉起
    /// （控制台会话内以用户身份运行，切到输入桌面注入）；拉起失败只记
    /// 一次日志并降级为仅看画面，不影响 SAS/画质/发帧。
    /// </summary>
    private void HandleInput(Dictionary<string, object> message)
    {
      object eventValue;
      if (!message.TryGetValue("event", out eventValue)) return;
      Dictionary<string, object> evt = eventValue as Dictionary<string, object>;
      if (evt == null) return;
      string type = MessageString(evt, "type");
      Dictionary<string, object> command = new Dictionary<string, object>();
      switch (type)
      {
        case "mouse-move":
          command["t"] = "move";
          command["x"] = MessageInt(evt, "x");
          command["y"] = MessageInt(evt, "y");
          command["sw"] = MessageInt(evt, "screenWidth");
          command["sh"] = MessageInt(evt, "screenHeight");
          break;
        case "mouse-move-relative":
          command["t"] = "relmove";
          command["dx"] = MessageInt(evt, "deltaX");
          command["dy"] = MessageInt(evt, "deltaY");
          break;
        case "mouse-down":
          command["t"] = "down";
          command["b"] = MessageString(evt, "button");
          break;
        case "mouse-up":
          command["t"] = "up";
          command["b"] = MessageString(evt, "button");
          break;
        case "mouse-wheel":
          command["t"] = "wheel";
          command["d"] = MessageInt(evt, "deltaY") < 0 ? 1 : -1;
          break;
        case "key-down":
          command["t"] = "keydown";
          command["key"] = MessageString(evt, "key");
          command["code"] = MessageString(evt, "code");
          command["mods"] = MessageInt(evt, "modifiers");
          break;
        case "key-up":
          command["t"] = "keyup";
          command["key"] = MessageString(evt, "key");
          command["code"] = MessageString(evt, "code");
          command["mods"] = MessageInt(evt, "modifiers");
          break;
        case "text":
          command["t"] = "text";
          command["s"] = MessageString(evt, "text");
          break;
        default:
          return;
      }
      try
      {
        string reason;
        if (!inputChannel.IsReady && !inputChannel.EnsureHelper(out reason))
        {
          if (!inputFailureLogged)
          {
            Log("输入助手不可用（" + reason + "），键鼠注入降级为仅看画面；SAS 与画质仍可用");
            inputFailureLogged = true;
          }
          return;
        }
        if (!inputChannel.Send(new JavaScriptSerializer().Serialize(command)))
        {
          if (!inputFailureLogged)
          {
            Log("输入助手管道发送失败，键鼠注入降级为仅看画面");
            inputFailureLogged = true;
          }
        }
      }
      catch (Exception error)
      {
        if (!inputFailureLogged)
        {
          Log("输入转发异常：" + error.Message);
          inputFailureLogged = true;
        }
      }
    }

    /// <summary>
    /// 登录前会话画质档位热调整：控制端复用会话页画质下拉的 quality-set 消息
    /// （与 SAS 同通路，明文 relay-data），服务映射为保守的采集参数立即生效，
    /// 无需改 service.json 重启服务。未知档位忽略；映射值本身即保守区间，
    /// 仍做一次夹取防御。帧率由采集循环每轮读取，下一帧即生效。
    /// </summary>
    private void ApplyQualityProfile(string profile)
    {
      int width;
      long quality;
      int fps;
      switch (profile)
      {
        case "smooth":
          width = 960; quality = 50; fps = 2;
          break;
        case "balanced":
          width = 1280; quality = 65; fps = 3;
          break;
        case "sharp":
          width = 1600; quality = 72; fps = 5;
          break;
        case "ultra":
          width = 1920; quality = 80; fps = 8;
          break;
        default:
          return;
      }
      if (width < 320) width = 320;
      if (width > 3840) width = 3840;
      if (quality < 1) quality = 1;
      if (quality > 100) quality = 100;
      if (fps < 1) fps = 1;
      if (fps > 30) fps = 30;
      options.MaxFrameWidth = width;
      options.Quality = quality;
      options.MaxFps = fps;
      Log("画质调整：" + profile + "（宽 " + width + " 质量 " + quality + " 帧率 " + fps + "）");
    }

    private void HandleInvite(Dictionary<string, object> payload)
    {
      string sessionId = MessageString(payload, "sessionId");
      string controllerId = MessageString(payload, "controllerId");
      if (sessionId.Length == 0 || controllerId.Length == 0) return;
      if (activeSessionId != null)
      {
        Reject(sessionId, "reject-busy");
        return;
      }
      string accessMode = MessageString(payload, "accessMode");
      if (accessMode.Length == 0) accessMode = "pairing";
      // 仅接受 unattended：pairing 需要被控端界面人工确认，登录前没有界面。
      if (accessMode != "unattended" || MessageString(payload, "pairingCode").Length != 0)
      {
        Reject(sessionId, "unsupported-mode");
        return;
      }
      string verdict = access.Verify(
        sessionId, MessageString(payload, "hostId"), controllerId, MessageString(payload, "accessProof"));
      if (verdict != "ok")
      {
        Log("邀请校验未通过：" + verdict);
        Reject(sessionId, RejectReason(verdict));
        return;
      }
      activeSessionId = sessionId;
      activeControllerId = controllerId;
      inputFailureLogged = false;
      Dictionary<string, object> acceptPayload = new Dictionary<string, object>();
      acceptPayload["sessionId"] = sessionId;
      Send(BuildEnvelope("session-accept", acceptPayload));
      Log("会话 " + sessionId + " 已建立（看画面 + 键鼠助手 + SAS）");
    }

    private void HandleRelayStart(Dictionary<string, object> payload)
    {
      string sessionId = MessageString(payload, "sessionId");
      if (sessionId.Length == 0 || sessionId != activeSessionId) return;
      StartCapture(sessionId, activeControllerId);
    }

    /// <summary>结束会话并停采集；sessionId 为空表示结束当前任意会话。</summary>
    private void EndSession(string sessionId)
    {
      if (sessionId.Length > 0 && sessionId != activeSessionId) return;
      activeSessionId = null;
      activeControllerId = null;
      captureThread = null;
      // 采集线程每轮检查 activeSessionId，自然退出；不强制 join，避免阻塞接收循环。
    }

    private static string RejectReason(string verdict)
    {
      // 与桌面端 verdictReason 词表一致，控制端按本机语言翻译。
      switch (verdict)
      {
        case "disabled": return "access-disabled";
        case "locked": return "access-locked";
        case "replayed": return "access-replayed";
        default: return "access-invalid-proof";
      }
    }

    private void Reject(string sessionId, string reason)
    {
      Dictionary<string, object> payload = new Dictionary<string, object>();
      payload["sessionId"] = sessionId;
      payload["reason"] = reason;
      Send(BuildEnvelope("session-reject", payload));
    }

    private void StartCapture(string sessionId, string controllerId)
    {
      captureThread = null;
      captureHelperMode = false;
      // 旧采集线程（若仍在）会因会话 id 不再匹配而自行退出。
      Thread thread = new Thread(new ThreadStart(delegate { CaptureLoop(sessionId, controllerId); }));
      thread.IsBackground = true;
      captureThread = thread;
      thread.Start();
    }

    private void CaptureLoop(string sessionId, string controllerId)
    {
      while (!stopping && sessionId == activeSessionId)
      {
        ClientWebSocket socket = activeSocket;
        if (socket == null || socket.State != WebSocketState.Open) return;
        CapturedFrame frame;
        try
        {
          frame = CaptureFrame();
        }
        catch (Exception error)
        {
          // 无物理屏 / 沙箱限制显示访问 / 会话内采集助手也不可用：
          // 结构化告知控制端并结束本次会话。
          Log("采集不可用：" + error.Message);
          Dictionary<string, object> stopPayload = new Dictionary<string, object>();
          stopPayload["sessionId"] = sessionId;
          stopPayload["reason"] = "capture-unavailable";
          Send(BuildEnvelope("relay-stop", stopPayload));
          EndSession(sessionId);
          return;
        }
        Dictionary<string, object> framePayload = new Dictionary<string, object>();
        framePayload["sessionId"] = sessionId;
        framePayload["width"] = frame.Width;
        framePayload["height"] = frame.Height;
        framePayload["timestamp"] = NowMillis();
        framePayload["encoding"] = "jpeg";
        framePayload["data"] = Convert.ToBase64String(frame.Jpeg);
        Dictionary<string, object> payload = new Dictionary<string, object>();
        payload["sessionId"] = sessionId;
        payload["targetId"] = controllerId;
        payload["frame"] = framePayload;
        if (!Send(BuildEnvelope("relay-frame", payload))) return;
        // 帧率每轮读取：控制端 quality-set 热调整下一帧即生效。
        Thread.Sleep(1000 / Math.Max(1, options.MaxFps));
      }
    }

    /// <summary>
    /// 取一帧：优先本进程直接 GDI 采集；失败时切换到会话内采集助手
    /// （SYSTEM 服务在 Session 0 直接 BitBlt 读不到用户会话显示表面，
    /// 实机验证 BitBlt failed code 6）。切换后本会话内恒走助手。
    /// </summary>
    private CapturedFrame CaptureFrame()
    {
      if (captureHelperMode) return captureChannel.Capture(options.MaxFrameWidth, options.Quality);
      try
      {
        return ScreenCapture.CaptureJpeg(options.MaxFrameWidth, options.Quality);
      }
      catch (Exception error)
      {
        Log("直接采集失败（" + error.Message + "），切换到会话内采集助手");
        captureHelperMode = true;
        return captureChannel.Capture(options.MaxFrameWidth, options.Quality);
      }
    }

    private string BuildHello(PreloginIdentity identity)
    {
      Dictionary<string, object> capabilities = new Dictionary<string, object>();
      // 登录前看画面仅观看：输入注入需安全桌面方案，本阶段不开放。
      capabilities["remoteControl"] = false;
      capabilities["fileTransfer"] = false;
      capabilities["clipboard"] = false;
      capabilities["unattended"] = identity.UnattendedEnabled;
      capabilities["service"] = true;
      Dictionary<string, object> device = new Dictionary<string, object>();
      device["id"] = identity.DeviceId;
      device["name"] = identity.DeviceName;
      device["platform"] = "windows";
      device["arch"] = Environment.Is64BitProcess ? "x64" : "x86";
      device["appVersion"] = ServiceHost.Version;
      device["capabilities"] = capabilities;
      Dictionary<string, object> payload = new Dictionary<string, object>();
      payload["device"] = device;
      if (options.AccessToken.Length > 0) payload["token"] = options.AccessToken;
      if (options.GroupId.Length > 0) payload["groupId"] = options.GroupId;
      return BuildEnvelope("hello", payload);
    }

    private string BuildEnvelope(string type, Dictionary<string, object> payload)
    {
      Dictionary<string, object> envelope = new Dictionary<string, object>();
      envelope["v"] = 1;
      envelope["id"] = Guid.NewGuid().ToString("N");
      envelope["type"] = type;
      envelope["ts"] = NowMillis();
      // 服务端校验消息来源与连接身份一致；注册后从 deviceId 填入。
      if (deviceId.Length > 0) envelope["from"] = deviceId;
      envelope["payload"] = payload;
      JavaScriptSerializer json = new JavaScriptSerializer();
      return json.Serialize(envelope);
    }

    private bool Send(string envelopeText)
    {
      ClientWebSocket socket = activeSocket;
      if (socket == null) return false;
      lock (sendGate)
      {
        if (socket.State != WebSocketState.Open) return false;
        try
        {
          byte[] bytes = Encoding.UTF8.GetBytes(envelopeText);
          socket.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None)
            .GetAwaiter().GetResult();
          return true;
        }
        catch (Exception error)
        {
          if (!stopping) Log("发送失败：" + error.Message);
          return false;
        }
      }
    }

    private void TrySendPing()
    {
      if (stopping) return;
      Dictionary<string, object> payload = new Dictionary<string, object>();
      payload["timestamp"] = NowMillis();
      Send(BuildEnvelope("ping", payload));
    }

    /// <summary>接收一条完整文本消息；对端关闭时返回 null。</summary>
    private static string ReceiveText(ClientWebSocket socket)
    {
      MemoryStream buffer = new MemoryStream();
      byte[] chunk = new byte[64 * 1024];
      while (true)
      {
        WebSocketReceiveResult result = socket
          .ReceiveAsync(new ArraySegment<byte>(chunk), CancellationToken.None)
          .GetAwaiter().GetResult();
        if (result.MessageType == WebSocketMessageType.Close) return null;
        buffer.Write(chunk, 0, result.Count);
        if (buffer.Length > 8 * 1024 * 1024) throw new InvalidOperationException("信令消息过大");
        if (result.EndOfMessage) break;
      }
      return Encoding.UTF8.GetString(buffer.ToArray());
    }

    private static string MessageString(Dictionary<string, object> record, string key)
    {
      object value;
      if (record == null || !record.TryGetValue(key, out value) || value == null) return "";
      return value is string ? (string)value : Convert.ToString(value);
    }

    private static int MessageInt(Dictionary<string, object> record, string key)
    {
      object value;
      if (record == null || !record.TryGetValue(key, out value) || value == null) return 0;
      try { return Convert.ToInt32(value); } catch { return 0; }
    }

    private static Dictionary<string, object> MessagePayload(Dictionary<string, object> message)
    {
      object payload;
      if (message.TryGetValue("payload", out payload) && payload is Dictionary<string, object>)
      {
        return (Dictionary<string, object>)payload;
      }
      return new Dictionary<string, object>();
    }

    private static long NowMillis()
    {
      return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
    }

    /// <summary>可被 Stop() 打断的睡眠；返回 true 表示已请求停止。</summary>
    private bool InterruptibleSleep(int milliseconds)
    {
      int elapsed = 0;
      while (elapsed < milliseconds && !stopping)
      {
        Thread.Sleep(Math.Min(500, milliseconds - elapsed));
        elapsed += 500;
      }
      return stopping;
    }

    private static void Log(string message)
    {
      Console.WriteLine("[prelogin] " + DateTime.Now.ToString("HH:mm:ss") + " " + message);
      ServiceLog.Write(message);
    }
  }

  /// <summary>
  /// 服务事件日志：追加写入文件（SCM 模式没有控制台，注册/鉴权/采集等
  /// 运行事件的可诊断性依赖此文件）。单代滚动：超过 1MB 重开，避免无限增长；
  /// 目录不存在时自动创建；一切写失败静默降级，绝不影响主流程。
  /// </summary>
  public static class ServiceLog
  {
    private const long MaxBytes = 1024 * 1024;
    private static readonly object Gate = new object();
    private static string path = "";

    public static void Configure(string logPath)
    {
      lock (Gate) path = logPath ?? "";
    }

    public static void Write(string message)
    {
      lock (Gate)
      {
        try
        {
          if (path.Length == 0) return;
          string directory = Path.GetDirectoryName(path);
          if (!string.IsNullOrEmpty(directory) && !Directory.Exists(directory)) Directory.CreateDirectory(directory);
          FileInfo info = new FileInfo(path);
          if (info.Exists && info.Length > MaxBytes) info.Delete();
          File.AppendAllText(
            path,
            DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine,
            new UTF8Encoding(false));
        }
        catch
        {
          // 日志失败不影响主流程。
        }
      }
    }
  }
}
