# Windows 服务化（第一阶段）

本文档说明 Orange Desk 的 Windows 系统服务组件：它解决什么问题、如何安装卸载、
当前覆盖了哪些能力、还有哪些没有做。

## 为什么需要服务

主程序（Electron）以用户会话内的普通进程运行。这带来两个限制：

1. 用户未登录（停在登录界面）时，程序根本没有运行，外部无法连接。
2. 程序被意外关闭后，没有任何机制把它拉起来。

Windows 的做法是拆成两个进程：

```
OrangeDeskService（SYSTEM 服务，Session 0，随系统启动）
  - 守护循环：发现控制台用户已登录且代理未运行时，
    用 WTSQueryUserToken + CreateProcessAsUser 在用户桌面拉起代理
  - 保活：代理异常退出后按 15 秒节流重试
  - SAS 代发：经 sas.dll!SendSAS 发送 Ctrl+Alt+Del
  - 屏幕采集通道：capture-frame 经 GDI 显示级抓取物理屏幕
  - 登录前看画面：--prelogin 以桌面设备身份直连信令服务，
    无人值守鉴权后经中继向控制端转发低帧率画面，
    并代发 Ctrl+Alt+Del（看画面 + SAS + 键鼠注入）
  - 登录前键鼠注入：服务以 SYSTEM 取得控制台用户令牌拉起会话内
    输入助手（--input-helper），助手切到输入桌面后 SendInput
  - 登录前画面采集：Session 0 直接 BitBlt 失败时切换到会话内
    采集助手（--capture-helper），在用户桌面采集后经管道回传 JPEG

Orange Desk 主程序（用户会话内的代理角色）
  - 与用户桌面交互：采集、输入注入、剪贴板等
```

两个进程经本机命名管道 `\\.\pipe\orangedesk-svc` 通信（JSON 行协议），
主进程侧的客户端是 `packages/desktop/src/main/services/service-bridge.ts`。
服务是**可选组件**：未安装时主程序一切照旧，所有服务请求返回“不可用”，
功能自动回退本地驱动。

## 安装与卸载

前提：Windows、管理员权限、已构建主程序（NSIS 安装包或开发构建）。

```powershell
# 1. 编译服务程序（用 .NET Framework 自带 csc.exe，无需装 SDK）
npm run build:service        # 产物 build\orangedesk-service.exe

# 2. 以管理员安装并启动服务（自动查找已安装的 Orange Desk.exe）
powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
#    代理不在默认位置时显式指定：
powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -AgentPath "D:\path\to\Orange Desk.exe"

# 3. 卸载（管理员）
powershell -ExecutionPolicy Bypass -File scripts\uninstall-service.ps1
```

安装脚本会注册自启动服务并配置异常退出自动重启（10 秒后重试，最多 3 次）。

### 开发调试：控制台模式

不注册服务、不需要管理员，用普通权限跑同样的管道服务：

```powershell
build\orangedesk-service.exe --console          # 管道服务，不拉代理
build\orangedesk-service.exe --console --watch  # 同时开启代理守护
build\orangedesk-service.exe --console --prelogin --signaling ws://127.0.0.1:7480
                                             # 登录前看画面：直连信令并转发画面，不启动管道服务
```

生产环境启用登录前看画面：安装时传 `-EnablePrelogin -SignalingUrl ws://... [-AccessToken ...] [-GroupId ...]`，
脚本把配置写入 `C:\ProgramData\OrangeDesk\service.json`（`enabled` 默认关闭，服务启动时读取）。
服务以本机用户配置目录中最新的 `identity.json`/`access.json` 作为设备身份与无人值守凭据。
service.json 支持可选字段：`logPath`（配置后服务与登录前事件——启动、注册成功、SAS 代发、停止、管道异常——以 UTF-8 追加写入该文件，超 1 MB 删除重开，写入失败静默；不配置则只写控制台输出）、`maxFrameWidth`/`quality`/`maxFps`（登录前采集与中继调优，默认 1280 / 65 / 3，非法值忽略保持默认）。安装脚本只写 `enabled`/`signalingUrl`/`accessToken`/`groupId` 四项，可选字段需手工编辑该文件；卸载脚本会删除该配置文件。

## 管道协议

每行一条 JSON 请求，服务回一行 JSON 响应：

| 命令 | 响应 | 说明 |
| --- | --- | --- |
| `{"cmd":"ping"}` | `{ok,service,version,pid,consoleSessionId,consoleUser,consoleState}` | 探活 + 控制台会话信息 |
| `{"cmd":"sas"}` | `{ok}` 或 `{ok:false,error}` | 代发 Ctrl+Alt+Del |
| `{"cmd":"agent-status"}` | `{ok,running,pid,agentPath}` | 代理运行状态 |
| `{"cmd":"start-agent"}` | `{ok}` 或 `{ok:false,error}` | 立即拉起代理 |
| `{"cmd":"stop"}` | `{ok,stopping}` | 停止服务（控制台模式退出进程） |
| `{"cmd":"capture-frame"}` | `{ok,width,height,jpeg}` 或 `{ok:false,error}` | GDI 显示级抓取一帧物理屏幕：宽超 1920 等比缩小，JPEG 质量 80，jpeg 为 base64 字符串；采集不可用（无物理屏/受限环境）返回结构化错误，不崩溃不断连 |

未知命令与畸形 JSON 一律返回 `{ok:false,error}`，不断开连接。

## 第一阶段已覆盖

- **登录即在线**：用户登录后服务自动拉起代理并保活（每 5 秒检查，失败 15 秒节流）。
- **SAS 服务代发**：主进程的「发送 Ctrl+Alt+Del」优先经服务执行，服务不可用时回退本地输入桥。
- **服务侧屏幕采集通道（登录前画面第一步）**：`capture-frame` 经 GDI 显示级抓取物理屏幕——读的是显示表面而非会话资源，设计上登录界面/UAC 安全桌面内容同样可见；帧宽超 1920 等比缩小后以 JPEG 质量 80 编码，base64 经管道返回，采集不可用时返回结构化错误。开发环境已验证用户会话内的真实采集（verify-service 真实编译 + 真实管道往返 + JPEG 完整性校验）；Session 0 与安全桌面的真实表现待真机复验。
- **登录前看画面（看画面 + 键鼠注入 + SAS + 画质档位热调整）**：`--prelogin` 模式下服务以桌面设备身份直连信令服务注册（capabilities 上报 service=true、remoteControl=false，remoteControl=false 是登录前标记，控制端对登录前设备仍走中继输入），控制端以无人值守模式邀请时，服务用本机 access.json 密钥按桌面端 AccessGuard 同语义校验 HMAC 证明（失败 5 次锁定 5 分钟、sessionId 防重放），通过后接受会话；控制端发 relay-start 后以 GDI 采集按 1280 宽/JPEG 65/3 帧每秒经中继转发画面，采集不可用时回 `relay-stop reason=capture-unavailable`。控制消息放行 SAS、键鼠输入与画质档位：控制端 `{kind:'sas'}` 经服务以 SYSTEM 身份 `sas.dll!SendSAS` 代发 Ctrl+Alt+Del；`{kind:'input'}` 经服务翻译为助手命令，转发给命名管道 `orangedesk-input` 上的会话内输入助手（`--input-helper`，服务以 `WTSQueryUserToken` + `CreateProcessAsUser` 以控制台用户身份拉起，助手 `OpenInputDesktop`/`SetThreadDesktop` 跟随输入桌面后 `SendInput`；坐标按帧像素换算到物理虚拟屏，修饰键按状态增减，助手拉起失败只记一次日志并降级为仅看画面，SAS/画质不受影响）；`{kind:'quality-set', profile}` 复用会话页画质下拉的同一条消息，服务按保守映射热调整采集参数（宽×质量×帧率：smooth 960/50/2、balanced 1280/65/3、sharp 1600/72/5、ultra 1920/80/8，帧率下一帧即生效，调整写入服务事件日志）；控制端无 ECDH 时数据通道走明文兜底，与中继帧一致；文件/剪贴板消息仍忽略；会话页对登录前设备显示登录/锁屏可操作提示。与桌面代理复用同一 deviceId：用户登录、代理上线注册后信令服务以 4001 踢掉服务连接，服务让位不再抢回；服务模式下代理退出（用户注销）后自动恢复看画面。配对码/已记住设备模式的邀请在登录前一律拒绝（登录前没有可交互界面）。助手日志在 `%ProgramData%\OrangeDesk\input-helper.log`，服务日志在 `service.log`。
- **会话内助手拉起（实机验证后的关键约束）**：服务以 SYSTEM 拉起会话内进程时，`DuplicateTokenEx` 必须用 `TOKEN_ALL_ACCESS(0xF01FF)` + `TokenPrimary` + `SecurityIdentification`，且服务启动时需启用 `SeTcbPrivilege`/`SeAssignPrimaryTokenPrivilege`/`SeIncreaseQuotaPrivilege`；`STARTUPINFO.lpDesktop` **不要**指定 `WinSta0\Default`——从 Session 0 指定时子进程建好即死（不执行任何代码），不指定时随令牌落到控制台会话活动桌面，采集与注入均正常。画面采集同理：Session 0 直接 `BitBlt` 返回 code 6，故 `CaptureLoop` 直采失败后切换到 `--capture-helper`（管道 `orangedesk-capture`，助手在用户桌面采集后回传 JPEG）。以上均已在真实 SYSTEM 服务上验证（画面帧、鼠标移动、CapsLock 切换、画质热调整）。
- **状态可见**：设置页「锁屏/登录界面可控」区块显示服务安装与运行状态。
- **服务在线可见**：服务在线时设备向其他设备上报「服务常驻」能力位，设备卡片显示对应标签。
- **自动化验证**：`npm run verify` 含 `verify-service.mjs`（31 项，真实编译 + 真实管道往返 + 采集真实往返；沙箱/无头环境采集走结构化错误分支）与 `verify-prelogin.mjs`（20 项，进程内真实信令服务 + 真实服务进程：注册、无人值守正向、中继帧完整性与帧率、session-end 停帧、重放/无效证明/锁定/模式拒绝、登录前事件写入服务日志文件、源码与脚本接线；沙箱/无头环境采集走 capture-unavailable 降级分支）。

## 尚未实现（后续阶段）

- **登录前文件/剪贴板注入**：登录前看画面、SAS 代发与键鼠注入已落地（服务直连信令 +
  无人值守鉴权 + 中继转发 + 会话内输入助手，见上文）；还差登录前文件/剪贴板控制消息
  （登录前无用户会话可落盘/挂载剪贴板，需另行设计）。登录前键鼠注入的真实安全桌面
  表现（锁屏/登录界面）需在管理员真机上复验，自动化只验证处理链与降级行为。
- **登录前看画面的体验限制（v1）**：仅 unattended 模式；无 ECDH（明文 JPEG 经信令中继，
  与现有中继明文兜底一致，生产建议 WSS）；
  默认保守档（画质下拉可热调整，service.json 可调初始值）；仅同设备组；控制消息仅放行 SAS、键鼠与画质档位；userData 扫描为启发式（取最近写入的身份文件）。
- 服务安装器的图形化入口（当前为脚本）。
- 服务程序的代码签名。

真机注意：SAS 代发在当前开发环境（非交互沙箱）返回成功，但安全桌面上的
实际行为（登录界面收到 Ctrl+Alt+Del）需在真实机器上复验；登录前看画面会话中的
SAS 代发走同一 `SendSAS` 路径，复验结论相同。capture-frame 在
登录界面/UAC 安全桌面的实际抓取效果同样需真机复验（GDI 显示级抓取设计上
同样可见，开发环境仅验证了用户会话内的采集）。登录前看画面同理：开发环境
验证的是用户会话内的服务进程直连信令并真实发帧，Session 0 下登录界面/UAC
桌面的实际画面效果需真机复验。
