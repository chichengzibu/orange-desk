# 架构说明

## 分层

```
┌────────────────────────── 桌面客户端（Renderer / Vue 3） ──────────────────────────┐
│  Views → Pinia Stores → SecureChannel → Services（信令 / WebRTC / 中继 / 捕获）    │
└────────────────────────────────┬───────────────────────────────────────────────────┘
                                 │ 类型化预加载桥接（contextBridge）
┌────────────────────────────────┴───────────────────────────────────────────────────┐
│  Electron 主进程：窗口 / IPC / 身份与无人值守凭据 / 剪贴板 / 下载 / 输入注入       │
└─────────────────────────────────────────────────────────────────────────────────────┘
                                 │ WebSocket 信令（协商 + 可选中继）
┌────────────────────────────────┴───────────────────────────────────────────────────┐
│  信令服务：设备注册表 / 会话管理器 / 消息路由（只见密文）                          │
└─────────────────────────────────────────────────────────────────────────────────────┘
                                 │ WebRTC 媒体流 + 数据通道（点对点，优先）
                         控制端 ◀──────────────────▶ 被控端
```

## 连接时序

1. 两端连接信令服务并发送 `hello`（可携带接入令牌与设备组）；服务校验令牌、规范化设备组后，只返回**同组**在线设备列表。
2. 控制端发送 `session-invite`：`pairing` 模式携带配对码，`unattended` 模式携带与本次会话绑定的 HMAC 证明。服务端校验凭据格式、邀请频率、设备组与会话 id 唯一性后转发。
3. 被控端授权：`pairing` 模式由用户确认配对码；`unattended` 模式由主进程 `AccessStore` 校验证明并自动接受。通过后采集屏幕流，回复 `session-accept`。
4. 双方各自生成 ECDH P-256 密钥对，通过 `session-key` 交换公钥（服务端只转发），派生 AES-256-GCM 会话密钥与 6 位 SAS 校验码。
5. 按连接策略建连（默认直连优先）：控制端创建 `RTCPeerConnection` 与数据通道，offer 中同时预留 `recvonly` 的视频与音频 m-line（见「单向媒体协商」），发送 `signal-offer`；被控端加入屏幕轨道与系统音频轨道（音频不可用时只加屏幕）并回复 `signal-answer`；双方交换 `signal-ice`。
6. P2P 建立后，画面通过媒体轨道单向传输；键鼠、文件分片、剪贴板与续传控制消息统一由 `SecureChannel` 加密后经同一数据通道双向传输。
7. 若 8 秒内未建立 P2P 或协商失败，控制端发送 `relay-start` 进入中继模式：被控端定时编码 JPEG 帧，经 `relay-frame` 转发；业务数据改走 `relay-data`。被动方通过 `activate()` 激活本地中继会话。登录前设备（service 能力位且 remoteControl=false）只有服务转发画面、无 P2P 端点，控制端识别后跳过直连等待直接中继。
8. 中继期间控制端每 20 秒发起一次择优升级：`path-upgrade(prepare)` → 新建 P2P 会话并完成 ICE → `path-upgrade(ready)` → 双方同步释放中继、切换数据通道；失败则 `path-upgrade(abort)` 保持中继。
9. 任一端发送 `session-end` 结束会话；断开时按策略保留传输缓存供续传。对端连接异常断开时服务端终结会话并把 `session-end`（无用户主动断开原因）转发给对方，控制端用原凭据自动重邀恢复会话（最多 3 轮；用户主动断开标记 `user-ended`/`user-disconnect`，不触发重连；恢复邀请被明确拒绝/取消时立即中止并保留具体原因，邀请发出后限时未应答则放弃并发送 `session-cancel` 清理会话、关闭被控端弹窗）。

## 包职责

| 包 | 职责 | 依赖方向 |
| --- | --- | --- |
| `@orange-desk/shared` | 协议、领域模型、常量、IPC 通道、位图与 base64 工具 | 无 |
| `@orange-desk/signaling` | 设备注册、会话路由、心跳与断线清理 | shared |
| `@orange-desk/desktop` | Electron 客户端全部 UI 与本地能力 | shared |

依赖只允许从上层指向 `shared`，不存在循环依赖。

## 关键设计

### 协议信封

所有 WebSocket 消息使用统一信封：`{ v, id, type, ts, from, to, payload }`。`from` 由服务端覆盖为连接身份，客户端无法伪造来源。`Message` 类型使用分布式条件类型保证 `type` 与 `payload` 联动收窄。

### 会话约束

`SessionManager` 用 `byDevice` 映射保证一台设备同时只在一个会话内，并拒绝重复的会话 id（防止无人值守证明被重放）；断线时自动结束关联会话并通知对端。`session-key`、`path-upgrade` 与中继消息均按会话成员关系校验后转发。

### 信令 TLS（WSS）

信令服务默认 `node:http` 明文（开发友好）；当 `ORANGE_TLS_CERT` 与 `ORANGE_TLS_KEY` 同时配置时改用 `node:https.createServer`，客户端可直接以 `wss://` 连接，`/healthz` 返回 `tls: true`。TLS 模式下明文 `ws://` 握手会被直接拒绝，不存在降级通道。注意必须用 `node:https` 而非 `node:http2` 的 `SecureServer`——后者与 `ws` 库的升级事件类型不兼容（历史踩坑）。`deploy/Dockerfile.signaling` + `deploy/docker-compose.yml` 提供含 coturn（长期静态凭据、`network_mode: host`、`--denied-peer-ip` 防内网探针）的公网部署模板，详见 `docs/DEPLOYMENT.md`；`scripts/verify-wss.mjs` 用自签证书 fixture 验证 TLS 健康检查、wss 注册与明文拒绝 6 项。

### 接入认证与设备组

`ServerConfig` 可选 `accessToken`：设置后，`hello` 必须携带相同令牌，否则返回 `AccessDenied(1010)` 并关闭连接；未设置时为开放模式，便于本机开发。

`hello.groupId`（默认 `default`）写入 `DeviceRegistry` 条目，`device-list`、`device-update` 广播与 `session-invite` / `relay-data` / `relay-frame` 的目标校验都按组过滤，实现多租户级的设备发现隔离。同一设备 id 不允许跨组冒用。

服务端还有两层滑动窗口限流：每连接消息数（`SIGNAL_RATE_LIMIT`/秒）与每设备邀请数（`INVITE_RATE_LIMIT`/分钟），超限返回 `RateLimited(1011)` 并丢弃消息，抑制刷屏与在线口令猜测。

### 无人值守访问

被控端在「设置」输入口令后，主进程 `AccessStore` 用 `SHA-256(域分隔前缀 + 口令)` 派生 32 字节密钥，只把派生结果写入 `userData/access.json`，明文口令不落盘、不进入渲染进程。密钥装载进 `AccessGuard`，同时由 `DeviceIdentity` 上报 `capabilities.unattended` 能力位。

控制端连接时本地派生同一密钥，生成 `HMAC-SHA256(key, sessionId|hostId|controllerId)` 的 base64 证明，随 `session-invite` 发送。`pairingCode` 置空，服务端只做格式校验，无法反推口令或复用证明。

被控端渲染层收到 `unattended` 邀请后，经预加载桥调用主进程 `access.verify()`：闸门先做常量时间 HMAC 比较，再检查会话 id 是否已消费（防重放），连续失败达到阈值则临时锁定。校验通过才自动 `acceptInvite(payload, true)`，跳过人工确认。

### 单向媒体协商（画面与音频）

画面与系统声音都只由被控端推送到控制端，因此控制端的 offer 必须显式预留接收用 m-line：`addTransceiver('video', { direction: 'recvonly' })` 与 `addTransceiver('audio', { direction: 'recvonly' })`。若只创建数据通道，offer 里没有对应 m-line，被控端即使在 answer 前 `addTrack` 也无法把轨道写入 SDP——answer 不能新增 offer 中不存在的 m-line，结果就是「连接成功但永远黑屏 / 无声」。视频侧的问题在真机联调中定位并修复，音频实现时按同一教训直接预留了 m-line。

### 远端音频

被控端通过 Chromium 桌面音频环回采集系统声音：`getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: <所选显示器 sourceId> }, echoCancellation/noiseSuppression/autoGainControl 关闭 } })`（配合 `desktopCapturer` 的 sourceId，走主进程授权的媒体权限回调）。采集到的音轨与屏幕视频轨一起 `addTrack` 进同一 `RTCPeerConnection`，经 DTLS-SRTP 传输，控制端把远端音轨挂到隐藏 `<audio>` 元素播放，并在会话页显示音频状态。音频不可用（无音频设备或采集失败）时静默降级为纯画面会话，不影响建连。中继模式不传输音频（JPEG 帧通道无音频承载），会话页明确提示。

### 连接择优

`ConnectionConfig`（策略、ICE 候选策略、TURN、候选池）持久化在渲染层本地设置，由 `buildIceServers()` 转换为 `RTCPeerConnection` 配置。默认 `DEFAULT_ICE_SERVERS` 以国内可达 STUN 为主（`stun.miwifi.com`、`stun.chat.bilibili.com`、`stun.hitv.com`），Google STUN 仅作海外兜底。`PeerSession.sampleQuality()` 基于 `getStats()` 读取 selected candidate-pair 判断 `host/srflx/prflx/relay` 路径，并计算 RTT 与上下行码率，会话页每 2 秒刷新。

**异地/NAT 后连接模型（对标 UU）**：信令服务器是两端唯一的必经会合点，本身可部署在任何公网可达位置；打洞失败时中继通道即内置的穿透兜底，客户端无需 frp/端口映射，配对码授权仅在被控端本地校验、与网络拓扑无关。

中继不关闭重连可能：`tryUpgrade()` 新建独立 P2P 会话，通过 `path-upgrade` 三阶段消息与对端同步切换，成功后释放中继采集与中继会话，失败则清理并保留中继。

### 屏幕源选择

主进程 `desktopCapturer.getSources({ types: ['screen'] })` 枚举全部显示器并返回稳定 `display_id` 与按 scaleFactor 换算的物理像素 `bounds`。设置优先按 `displayId` 匹配，旧版仅保存屏幕名称的配置仍可兼容；找不到时回退主屏。被控端收到输入事件后，用 `toAbsoluteInput()` 把相对画面坐标换算到所选显示器的虚拟桌面绝对坐标，负坐标副屏也能准确命中。捕获约束不硬编码 1920×1080，保留原始分辨率与 120 fps 上限（`CAPTURE_MAX_FRAME_RATE = 120`），实际帧率由自适应画质通过 `applyConstraints` 动态控制；轨道不可用或尺寸为空时明确失败。

### 自适应画质

`AdaptiveQualityController` 是纯逻辑决策器，按 `ConnectionQuality`（模式、候选类型、RTT、码率）折算网络压力级数，结合画质偏好（流畅/均衡/清晰/超清）得到目标等级 0–3，输出 `QualityTargets`（fps、JPEG 质量、最大宽度、码率上限）。最高等级由 `QUALITY_LEVELS.length` 推导，新增档位无需改动控制器。

采用非对称滞回：1 次拥塞样本即可降档（低延迟优先），连续 4 次恢复样本才升一档，避免画质抖动。质量采样每 1 秒一次，仅在目标变化时下发：中继模式调用 `RelayCapture.applyTargets()`（帧率变化会重启定时器），P2P 模式同时调用 `CaptureService.applyTargets()`（`applyConstraints` 控制采集帧率与宽度）和 `PeerSession.setMaxBitrate()`（`RTCRtpSender.setParameters` 约束码率并设置 `degradationPreference: maintain-framerate`，拥塞时优先降分辨率保帧率）。会话页展示当前档位与实际参数。

P2P 直连帧率目标由 `QualityTargets.p2pFps` 给出（流畅 15 / 均衡 30 / 清晰 120 / 超清 144），采集侧 `applyTargets()` 取 `max(fps, p2pFps)` 作为 `frameRate` 上限，配合 144 fps 捕获硬上限，在高刷屏下可获得远超传统 30/60 fps 的流畅度；码率上限同步放宽（超清档 50Mbps），由 `setMaxBitrate()` 兜底防拥塞。超清档采集宽度 3840（4K），4K 吞吐依赖硬件编码——协商时 `PeerSession.preferHardwareFriendlyCodecs()` 把 H.265/H.264 排到 VP9/VP8 之前（Electron ≥33 起集成 HEVC/H.264 硬编：Windows Media Foundation / macOS VideoToolbox / Linux VAAPI），软编 VP8 在 4K 下会掉帧。

### 鼠标锁定与相对鼠标

会话页可开启「鼠标锁定」（Pointer Lock）：控制端本地指针被锁定在画面内，浏览器给出 `movementX/Y` 增量，渲染层发送 `mouse-move-relative` 消息（与绝对 `mouse-move` 互斥，同一时刻只发一种）。被控端 `InputInjector` 对相对移动走 `relmove` 路径——Windows `SendInput` 不带 `ABSOLUTE` 标志，直接以增量大小说明位移，避免「远端指针撞屏幕边缘后控制端指针继续移动导致失步」的绝对坐标钳制问题，也天然适配被控端多屏与不同分辨率。锁定期间本地系统指针隐藏，ESC 或按钮解锁；手柄摇杆输入同样映射为相对移动增量。

### 端到端加密

`SessionCrypto` 使用 Web Crypto：ECDH P-256 生成密钥对、导出 SPKI 公钥、派生 AES-256-GCM 密钥；`SAS` 由 ECDH `deriveBits` 结果经 SHA-256 取前 4 字节生成 6 位数字。

`SecureChannel` 是透明加密层：同步 `send()` 只入队，后台串行 `seal()` 并按序投递；接收侧用 Promise 链保证解密顺序。密文封装为 `DataChannelMessage` 的 `sealed` 分支，因此 **WebRTC 数据通道与中继通道无需任何改动**，服务端只看到 `{ kind: 'sealed', iv, data }`。篡改或版本不匹配的消息直接丢弃并告警。

密钥广播由 `keyAnnounced` 保证只发一次，避免两端互相触发形成消息回环。

`SessionCrypto.initialize()` 对并发调用复用同一个 Promise：收到对端公钥时的补偿初始化可能与正常流程同时进入，若各自生成密钥对，会把「已广播的公钥」与「本地私钥」错配，导致双端 SAS 不一致。该竞态已由 `verify-crypto` 的并发用例锁定。

### 数据通道协议

`DataChannelMessage` 统一承载 `input`、`file-*`、`file-receipt`、`clipboard*`、`file-state*` 与 `sealed`。`WireTransport` 抽象抹平 WebRTC 与中继差异，文件传输、键鼠与剪贴板不感知底层模式。

文件传输先发送元数据，再按 12 KB 分片以 base64 发送，最后发送 `file-end`。发送端在缓冲超过 512 KB 时暂停并轮询等待；接收端确认分片完整后经 IPC 调用主进程 `saveReceivedFile()`：收敛文件名、在同目录临时写入后以硬链接原子发布到下载目录，重名自动追加序号，并返回绝对路径、大小与 SHA-256。只有收到 `file-receipt` 后发送端才标记完成，避免把“已发出”误报为“已落盘”。

**断点续传**：通道切换时 `detach(true)` 保留已收分片位图与源文件并把记录置为 `paused`；新通道 `attach()` 后接收端广播 `file-state`（位图），发送端据 `decodeMissingChunks()` 只补发缺失分片，再发送 `file-end` 并等待落盘回执。发送端也可手动暂停，界面点击「续传」后走相同位图协商。会话真正结束时 `detach(false)` 清空缓存。

### 中继降级

`RelayCapture` 把本地媒体流按当前画质目标给定的帧率绘制到隐藏 canvas 并编码为 base64 JPEG（默认 12 fps，自适应开启后动态调整），`RelayFrame` 经信令服务转发，控制端直接渲染为图片。中继不参与 WebRTC，完全绕开 NAT 穿透问题，代价是服务端带宽占用与画质下降。业务数据在中继下同样经 `SecureChannel` 加密。带宽优化三项已落地：**帧差跳帧**（`frameHasChanged` 网格分块采样，静态画面只发 2 秒心跳帧）、**加密帧路径**（控制端 `relay-start` 声明 `encryptedFrames`，帧走 `sealed` 信封，服务端只见密文；队列积压 >2MB 时丢帧保键鼠/文件）、**中继音频**（被控端 AudioWorklet 取环回音轨 → 16kHz mono PCM16 base64，约 7.8 块/秒，仍走加密数据通道；控制端按发送时钟顺序调度播放，音量与 P2P 共用同一控件）。

`RelaySession` 对 `relay-data` 做约 60 条/秒的限速队列并暴露 `bufferedAmount`，避免突发文件分片超过信令服务默认 120 条/秒的共享限流而被丢弃；画面帧与业务数据共同受该预算约束。通道释放时清空本地待发队列，文件续传通过新通道的位图协商恢复。

### 输入注入

主进程 `InputInjector` 按优先级选择适配器：

1. **Windows 内置**（默认，免编译）：`WindowsInputBridge` 启动常驻 PowerShell 进程，`Add-Type` 编译 C# 桥接器，通过 user32 `SendInput` 注入鼠标/键盘，并用 `VkKeyScanW` 处理文本；桥接进程显式启用 Per-Monitor V2 DPI 感知，保证高 DPI 下物理坐标与 Electron 页面坐标一致。TS 侧负责键名映射与 8 ms 鼠标节流（`ORANGE_INPUT_THROTTLE_MS` 可调）。
2. **robotjs**（可选）：原生模块可用时优先使用，覆盖 macOS/Linux。
3. **noop**：安全降级，只丢弃事件。

应用退出时 `before-quit` 释放子进程。

### 锁屏 / 安全桌面（对标 UU）

锁屏、登录界面与 UAC 提权弹窗运行在与交互桌面隔离的安全桌面上，普通 `SendInput` 注入到不了那里。这条链路由三部分组成：

- **控制台会话探测**（`ConsoleSessionService`）：启动时拉起一次性 PowerShell 进程，实测自身/控制台会话 id、窗口站、线程桌面与系统当前输入桌面（`OpenInputDesktop`）、锁定状态、SYSTEM/提权身份。输出按行解析 JSON，畸形输入归一化为保守默认值；结果缓存，供能力位推导与诊断。
- **输入桌面跟随**（`WindowsInputBridge`）：注入跑在桥接进程的专用工作线程上（主线程持有控制台窗口会导致 `SetThreadDesktop` 失败），每条注入命令前自动跟随一次系统输入桌面（400 ms 节流），因此被控端即使已锁屏，远端注入仍落在 Winlogon 持有的输入桌面上。`sas` 命令经 `sas.dll!SendSAS` 发送 Ctrl+Alt+Del。
- **能力位上报**：`DeviceIdentity.getLocalDevice()` 用探测结果推导 `service`（会话 0 服务常驻，或系统服务在线保活）与 `secureDesktop`（实测可打开输入桌面）两个能力位，经信令服务原样透传给控制端；探测失败按 false 保守上报，完全未探测（非 Windows 且无服务在线探测）不上报。

控制端会话工具栏的「发送 Ctrl+Alt+Del」按钮经数据通道 `sas` 消息请求被控端执行；被控端设置页「锁屏 / 登录界面可控」卡片展示桌面跟随结果并可重新检测。会话建立时被控端主动重新跟随一次输入桌面，避免沿用建连前的桌面快照。

注意：用户会话内的普通进程能触达锁屏与 UAC（`OpenInputDesktop` 在多数桌面权限下可成功），但「开机后无人登录也可控」需要 Windows 服务化（Session 0 + 用户会话代理）。服务化第一阶段（SYSTEM 服务 `OrangeDeskService` + 用户会话代理，登录后自动拉起与保活、SAS 服务代发）已落地，见 docs/SERVICE.md；服务在线时设备按实测上报 `service` 能力位（设备卡片显示「服务常驻」标签），登录前画面采集仍未实现。

### 剪贴板

主进程 IPC 返回 `{ text, image?, html?, files? }` 快照：文本用 `clipboard.readText`，图片用 `clipboard.readImage().toPNG()` 转 base64，富文本用 `readHTML/writeHTML`，文件列表用 `readFiles()` 读取并 base64 编码；写入时反向还原 `nativeImage`，文件经 `saveReceivedFile()` 安全落盘后以 `FileNameW` 格式写回系统剪贴板。渲染层把快照展开为 `clipboard` 消息，整体限制 64 MB、单文件 32 MB（sealed 信封 base64 后约 85 MB，落在 WebRTC 单消息与中继 ws 限额内），每次最多 8 个文件；更大文件走拖拽/文件面板的分片传输（200 MB、断点续传）。会话 store 记录 `lastClipboardReceived`（文本、图片、HTML、文件数与时间），用于区分“本机系统剪贴板已变”与“远端消息确实到达”。

### 被控端隐私屏

会话建立（被控端角色）后默认自动开启隐私屏：主进程 `PrivacyCoverService` 在**每个显示器**上创建无边框置顶 `BrowserWindow`（`setAlwaysOnTop(true, 'screen-saver')`、`frame: false`、`skipTaskbar`、`focusable: false`，页面为内置 data URL，显示当前远端会话提示）。遮挡只防“看”不防“操作”：`setIgnoreMouseEvents(true)` 让远端注入的鼠标事件穿透遮挡窗命中真实桌面。关键在于「旁人看到遮挡页、远端仍看到真实桌面」：Windows 10 19041+ 通过 PowerShell P/Invoke 调 `SetWindowDisplayAffinity(HWND, WDA_EXCLUDEFROMCAPTURE=17)`（旧构建回退 16），使遮挡窗口对本机屏幕捕获不可见，因此 `desktopCapturer` 采到的仍是真实桌面；`excludeFromCapture()` 同步返回结果，失败时共享屏上的遮挡自动撤销（否则会直接进入远端画面），退化为只遮挡未共享显示器。非 Windows 平台无法做到捕获排除，创建阶段即跳过被采集显示器（`capturedDisplayId`）。主窗口 `backgroundThrottling: false`：被遮挡后 Chromium 会把窗口判定为 occluded，若保留后台节流，中继模式的帧采集（renderer `setInterval` + canvas）会停摆、远端画面冻结——该回归已在 GUI 联调中实测并修复。`CommandOrControl+Alt+P` 全局快捷键与托盘菜单可随时切换；状态经 `PrivacySet`/`PrivacyGet` IPC 暴露给渲染层，会话页有手动开关按钮，`orangedesk.privacyScreen` 设置项持久化默认开启，会话结束（被控端 `reset()`）自动关闭。状态文本经 HTML 转义后注入遮挡页，防注入。

### 远程开机（WOL）

对标 UU 远程开机：被控端在线时随 `hello` 上报网卡 MAC（`DeviceInfo.wolMac`，12 位小写 hex，主进程 `device-identity` 从首个已分配 IPv4 的非内部网卡采集并缓存于 `identity.json`）。服务端 `DeviceRegistry` 维护 `wakeRecords`（设备 id → { mac, groupId, seenAt }，注册/断开/超时清扫都会写入，TTL 30 天），因此设备离线后仍能查到唤醒地址。控制端对**离线**设备点「远程开机」发 `wol-request{targetId}`；服务端校验目标不同组拒绝、无 MAC 记录拒绝、已在线拒绝，并复用邀请限流，然后把 MAC `broadcast('wol-notify')` 给同组的其他在线客户端——信令服务器没有局域网能力，魔术包由同网段的在线客户端代发（与 UU 同理）。收到 `wol-notify` 的客户端主进程用 `dgram` 发送 102 字节魔术包（`shared/utils/wake-on-lan.ts` 构造：6×FF + 16×MAC）到 `255.255.255.255` 与本机 IP 的 /8 /16 /24 定向广播，目标端口 9 和 7；回报 `wol-status` → 服务端校验请求方在线同组后转 `wol-result`，控制端显示唤醒结果。限制：目标机 BIOS/网卡需开启 WOL，且至少有一台同局域网的 OrangeDesk 设备在线代发。

### TURN 临时凭据（TURN REST API）

服务端 `GET /turn-credentials?deviceId=&token=`（与 `hello` 同一 `ORANGE_ACCESS_TOKEN` 校验）按 Google TURN REST 草案签发临时凭据：`username = <过期Unix秒>:<设备id>`、`credential = base64(HMAC-SHA1(ORANGE_TURN_SECRET, username))`，TTL 默认 12 小时（`ORANGE_TURN_TTL`），响应 `cache-control: no-store`。coturn 配 `--use-auth-secret --static-auth-secret=<同一密钥>` 即可在分配中继时自行校验，凭据到期自动失效，不再需要分发长期 TURN 密码。客户端渲染层 `services/turn-grants.ts` 缓存凭据（按 `username` 时间戳判过期、并发请求去重、信令地址/令牌变更时作废），在会话接受与邀请建立前预取（1.2 秒超时静默降级），`iceOptions()` 在用户未手动配置 TURN 时自动注入——用户只需填信令地址。手动配置的 TURN 优先于托管凭据；未启用 TURN 托管时接口返回 503，客户端回退纯 P2P/中继。

### 连接审计日志

无人值守访问的安全底线是「谁在什么时候连了这台机器、做了什么」可追溯。主进程 `AuditLog` 以 JSON Lines 追加写入 `userData/audit.jsonl`：单文件超 2 MB 滚动为 `.1` 备份，写入经 Promise 链串行化避免并发交错，读取跳过畸形行，写入失败静默降级（审计问题绝不影响会话与传输主流程）。

记录点分两层：**主进程决策点**直接记录不可伪造的事件——无人值守校验裁决（`access-verify`，含锁定触发）、文件落盘（`file-received`）、远程开机代发（`wol-sent`）、已记住设备移除（`trusted-removed`）；**渲染层**只能经 `audit:record` IPC 上报白名单内的事件（`session-start` / `session-end` / `file-sent`），控制端与被控端各记本机视角。设置页「连接记录」展示最近 50 条并支持清空；日志只保存在本机，不上传。

### 安全边界

- 渲染进程禁用 Node 集成，只能通过预加载暴露的 `window.orangedesk` 调用主进程。
- 主进程对外部链接只允许 `https://`。
- 配对码仅保存在本机 `identity.json`，不参与信令传输；无人值守派生密钥仅存在于主进程与 `access.json`，渲染层拿不到密钥本身。
- 已记住设备的长期密钥仅在端到端加密会话内交换，保存在主进程 `trusted-devices.json`；每台设备独立 `AccessGuard`，具备重放拦截与失败锁定。
- 手柄映射在控制端完成，把手柄输入翻译成普通键鼠事件，被控端无需理解手柄协议，也不新增协议面。
- 接入令牌只在 `hello` 中使用，服务端 `/healthz` 只暴露 `secured` 布尔值，不回显令牌；TLS 模式下 `/healthz` 的 `tls` 字段仅表明加密状态，证书与私钥只挂载在信令容器内。
- 服务端对凭据格式、设备组、会话成员、会话 id 唯一性与中继目标做校验，并做双层限流。
- 中继服务端只处理密文业务消息；明文降级时 UI 明确告警。
- 隐私屏遮挡页的状态文本（含远端设备名）经 HTML 转义注入，遮挡窗不可聚焦、不进任务栏，不会成为键盘注入目标。

## 扩展点

- **中继优化**（已实现）：帧差检测（64px 网格分块采样）在静态画面时跳帧、仅保留 2 秒心跳帧；中继通道经 AudioWorklet 采集环回声音，降采样 16kHz PCM16 分块走加密数据通道，控制端 ~100ms 抖动缓冲顺序播放；密钥就绪时画面帧改走 `sealed` 信封（`relay-data`），服务端不可读画面。
- **HDR 传输**：当前 Electron 34（Chromium 132）无法走通 HDR——屏幕采集侧（`desktopCapturer`/`getUserMedia`）只输出 SDR（系统 tone-mapping 后），WebRTC 侧颜色空间 RTP 头扩展虽已存在，但 HDR 编码与采集轨 HDR 开关在 W3C webrtc-extensions #253（2026-06「On the road to HDR」）仍在讨论，MediaCapabilities 甚至对 `webrtc` 类型拒绝 HDR 字段。要做 HDR 只能脱离 WebRTC 视频链路：原生插件走 Windows Graphics Capture 取 HDR/PQ 帧 → NVENC/AMF Main10 硬编 → 自建传输（Parsec/Moonlight 式私有栈），属于视频核心重写，列为远期。4K144 与 4:4:4 色度同理超出 WebRTC 默认 4:2:0 的范围，需要相同路线。
- **媒体流应用层加密**：在 `RTCPeerConnection` 之上使用 Insertable Streams（当前媒体依赖 DTLS-SRTP）。
- **原生驱动跨平台统一**：把 PowerShell 桥接模式扩展到 macOS（CGEvent）与 Linux（XTest）；隐私屏的捕获排除（WDA）同理可映射到 macOS `CGShieldingWindowLevel`。
- **服务化（登录前可控）**：把被控端注册为 Windows 系统服务（LocalSystem、Session 0）实现开机即在线，并在用户会话内配常驻代理负责用户桌面的采集与注入；服务侧负责安全桌面（锁屏/登录界面/UAC）与进程拉起。第一阶段已落地：`OrangeDeskService`（`packages/desktop/service/OrangeDeskService.cs`，csc 编译）以命名管道 `orangedesk-svc` 提供 ping/sas/agent-status/start-agent/stop，登录后经 `WTSQueryUserToken`+`CreateProcessAsUser` 在用户桌面拉起代理并保活；主进程 `ServiceBridge` 探活与 SAS 代发（服务不可用时回退本地输入桥）；服务在线时 `DeviceIdentity` 上报 `service` 能力位，控制端设备卡片显示「服务常驻」标签。安装/卸载为管理员脚本，详见 docs/SERVICE.md。剩余：服务侧安全桌面帧转发（登录前看画面/控制）。
- **分发自动化**：`electron-builder` 已配置三平台产物（Windows NSIS / macOS dmg / Linux AppImage+deb），自动更新已接入 electron-updater + GitHub Releases（上传需 `GH_TOKEN` 环境变量）；后续可接入代码签名消除 SmartScreen 警告。
- **TURN 托管**（已实现）：信令服务内置 TURN REST API（`GET /turn-credentials?deviceId=&token=`），按 Google TURN REST 草案用 HMAC-SHA1 签发 `过期秒:设备id` / 临时密码，coturn 配 `--use-auth-secret` + 同一 `ORANGE_TURN_SECRET` 即可校验；客户端在会话建立前自动领取并缓存（12 小时、并发去重、1.2 秒超时静默降级），只需填信令地址。后续可扩展多区域 relay 池。
