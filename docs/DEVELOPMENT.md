# 开发指南

## 环境

- Node.js ≥ 20（推荐 22 LTS）
- npm ≥ 9
- Windows / macOS / Linux 桌面环境

## 常用命令

在仓库根目录执行：

| 命令 | 作用 |
| --- | --- |
| `npm install` | 安装全部工作区依赖 |
| `npm run build` | 构建 shared、signaling、desktop |
| `npm run typecheck` | 全量类型检查 |
| `npm run dev:signaling` | 启动信令服务（默认端口 7480） |
| `npm run dev:desktop` | 启动 Electron 开发模式 |
| `npm run start:signaling` | 以构建产物启动信令服务 |
| `npm run package:win` / `package:mac` / `package:linux` | electron-builder 生成 NSIS / DMG / AppImage+deb 安装包 |
| `npm run clean` | 清理构建产物 |
| `npm run verify` | 全量构建 + 583 项自动化检查（见下） |
| `npm run build:service` | 编译 Windows 服务程序（`build\orangedesk-service.exe`，见 docs/SERVICE.md） |
| `npm run build:web` | 构建网页/移动控制端（esbuild 单文件产物 `packages/web/dist`，见 README「网页 / 移动控制端」） |
| `npm run verify:joint` | 连接**真实信令服务进程**，双端角色走完整链路并对照验证清单；默认地址无服务时自动拉起仓库内临时信令进程并在结束/退出时关闭，CI 亦直接执行 |
| `npm run verify:gui` | 自动拉起两个 Electron 实例，经 CDP 驱动真实界面完成连接 |
| `npm run verify:web` | 网页控制端端到端（70 项）：真实信令服务 + 静态服务器 + Electron 加载页面 + 原始 WebSocket 假被控端（收邀请、换密钥、解密 sealed 信封验证输入/SAS/聊天/画质档位/切屏请求与回报/文件接收闭环，文件断言比对页面回传 SHA-256 与脚本自算值；上传经 CDP 注入真实文件断言文件头与分片完整到达、回执驱动页面完成态；断点续传断言假被控端对 file-state-request 回已收分片位图、页面只补发缺失分片后文件完整接收且 SHA-256 一致；远程文件管理断言假被控端应答 fs-list/fs-read/fs-read-dir，页面目录浏览、单文件与文件夹下载后回传 SHA-256 一致回执、上传文件头携带 targetDir；远程电源断言锁定指令与确认后关机指令以 sealed remote-power 消息到达；拖拽即传断言合成 dragover/drop 事件后画面高亮提示出现与清除、文件分片完整到达；剪贴板双向 sealed 消息断言，含被控端推送 PNG 图片+富文本后页面图片预览与提示到达、打桩 navigator.clipboard.read 后读取发送的 sealed 消息携带图片完整到达被控端；中继音频 PCM 块送达后断言加密通道保持可用且页面无未捕获异常；中继下断言每 20 秒 path-upgrade prepare 与超时 abort 且模式保持中继；信令端口静态托管断言首页/app.js 逐字节一致/manifest/图标可访问且防路径穿越；无人值守与已记住设备走共享包 AccessGuard 真实 HMAC 校验，错误口令拒绝；断线自动恢复断言被控端异常终止后控制端自动用原凭据重邀、恢复后重回中继连接且新会话重建加密通道、被控端用户主动断开后控制端回列表且不重连；恢复邀请被拒快速失败（立即提示拒绝原因且不被通用「自动重连失败」文案覆盖）与恢复放弃后假被控端收到 session-cancel 清理断言）。发送端「续传」按钮的完整触发（真实通道中断后补发）无自动化覆盖，假被控端不建 WebRTC 通道；发送侧剪贴板图片用打桩 read 验证消息组装与加密到达，真实剪贴板读取需用户在环授权未纳入脚本 |
| `npm run verify:timeout` | 独立信令 + 双 Electron 实例：验证邀请无应答 30s 超时自解锁、超时后重试正常建立（9 项） |
| `npm run verify:display` | 拉起一个 Electron 实例，逐显示器枚举真实采集轨道并输出多屏目视清单 |

`npm run verify` 依次执行：

| 脚本 | 项数 | 覆盖内容 |
| --- | --- | --- |
| `verify-signaling.mjs` | 24 | 真实 WebSocket 服务：注册、邀请、ICE、中继、密钥协商、路径升级、加密信封、无人值守凭据与非法会话拒绝 |
| `verify-transfer.mjs` | 5 | base64、分片与重组编解码 |
| `verify-capture.mjs` | 13 | 多显示器稳定 ID 选择、原始分辨率捕获、无效源与无有效画面拒绝、系统声音环回捕获开关与 120fps 上限夹取、音频失败回退 |
| `verify-file-transfer.mjs` | 18 | 真实驱动文件收发、原子落盘、逐字节/SHA-256、重名与缺片拒绝、落盘回执、上传到指定目录（targetDir 文件头与按目录落盘）、速度采样纯函数（换算/零间隔/倒退）与传输记录速度字段、会话页速度/剩余时间文案接线 |
| `verify-relay.mjs` | 35 | `RelaySession` 主动/被动激活、数据与帧格式、批次限速、背压、停止与异常处理；加密帧 `relay-data` 路由与 2MB 丢帧、PCM 降采样/往返、帧差三态、中继音频与音量 store 接线 |
| `verify-crypto.mjs` | 16 | ECDH/SAS、AES-GCM 封包、篡改与版本拒绝、`SecureChannel` 顺序还原、并发初始化复用密钥对 |
| `verify-resume.mjs` | 19 | 通道中断、手动暂停、缓存丢失全量重传、逐字节还原与落盘哈希 |
| `verify-input-bridge.mjs` | 26 | Windows 虚拟键映射、命令转换（含相对位移 relmove）、C# 桥接结构与 DPI/SendInput 声明、输入桌面跟随与 SAS 命令、专用工作线程注入 |
| `verify-access.mjs` | 28 | 接入令牌、设备组隔离、双层限流、会话 id 唯一性、HMAC 证明与 `AccessGuard` 锁定/防重放 |
| `verify-adaptive.mjs` | 29 | 画质档位（含 4K144 超清档）、压力折算、非对称滞回、配置变更与中继收敛 |
| `verify-trusted-device.mjs` | 13 | 已记住设备：密钥交换、持久化、验真、重放与篡改拒绝 |
| `verify-user-features.mjs` | 120 | 手绘橘子图标、自启动、托盘常驻与单实例锁、会话建立超时兜底（邀请无应答走 cancel 收尾、被控端卡 connecting 自解锁、超时后不补发 session-end 防错误文案覆盖）、渲染进程崩溃/无响应兜底（先解除隐私屏遮挡再恢复界面、关窗同步解除遮挡、快捷键注册失败重试、遮挡页快捷键提示）、手柄映射与键位预设、多屏负坐标、低延迟参数、自动更新（electron-updater + GitHub Releases、设置页打开即同步状态）、无感知剪贴板同步、拖拽即传文件、4K144 超清档与硬件编码优先协商、自定义更新源（镜像/私有服务器）接线、会话聊天接线、远程截图、会话中切屏、设备搜索与备注、快捷按键面板、文件夹上传/下载、会话中画质切换、断开后锁定本机、设备页网页控制端二维码、登录前看画面会话横幅、登录前设备直连中继快速路径（桌面与网页控制端跳过 P2P 等待、不调度直连升级，共享谓词 isPreloginDevice）、断线自动恢复接线（手动挂断 user-ended 原因、异常终止自动重连与轮数上限、中继断线触发、网页端同构、横幅与双语文案）、恢复拒绝/取消/服务端错误快速失败与放弃后 session-cancel 清理接线 |
| `verify-wss.mjs` | 6 | TLS 证书加载、wss 握手与注册往返、TLS 端口拒绝明文、明文模式对照 |
| `verify-privacy-package.mjs` | 53 | 隐私屏 IPC/遮挡窗/WDA 回读校验/校验失败按主显示器兜底不加遮挡/捕获源 displayId 统一为 Electron 数字 id/鼠标穿透/后台节流/快捷键/自动开关/防窥双模式/自定义屏保图片/全屏沉浸/国内 STUN，electron-builder 目标、图标资产与 CI/CD 工作流 |
| `verify-wol-turn.mjs` | 16 | 远程开机：魔术包结构、MAC 归一化、定向广播、离线 MAC 记忆、wol-request→wol-notify 转发、wol-status→wol-result 回执、在线/未登记/跨组拒绝；TURN REST：HMAC 凭据签发与校验、令牌 401、超长 400、no-store、未启用 503、username 过期判定 |
| `verify-secure-desktop.mjs` | 37 | 锁屏/安全桌面链路：控制台会话探测归一化与真实探测交叉验证、缓存、能力位推导（service/secureDesktop 保守退化、服务在线上报「服务常驻」）、真实输入桥的桌面回报/跟随/SAS/注入存活、真实信令服务的能力位透传与旧客户端兼容 |
| `verify-audit.mjs` | 24 | 审计日志真实读写：追加与顺序、limit 截断、畸形/缺字段行跳过、超限滚动 .1、50 条并发追加、写入失败静默降级；渲染层白名单、主进程四类记录点、预加载桥、会话 store 与设置页接线、双语文案完整性 |
| `verify-remote-fs.mjs` | 42 | 远程文件管理：真实目录树列表/排序/parent/截断/错误代码，分片读取边界与 300KB 逐块还原，stat 属性查询，磁盘字节源块缓存与跨块边界逐字节还原，sendFromSource 假通道完整发送序列（文件头/分片/收尾），目录请求 10 秒超时兜底、上传到当前目录接线、walk 目录遍历（递归收集/结构保留/非目录与不存在错误代码）、saveReceivedFileRel 相对路径落盘（结构还原 + 拒绝路径穿越），shared 协议与主进程/preload/会话 store/会话页/双语文案接线断言 |
| `verify-service.mjs` | 31 | Windows 服务化：csc 真实编译、控制台模式真实管道往返（ping 字段、5 连发竞态、sas 结构化响应、agent-status、start-agent 未配置报错、未知命令/畸形 JSON 容错、stop 退出、stop 后重拉）、capture-frame 采集真实往返（JPEG SOI/EOI 与尺寸完整、可重复调用；沙箱/无头环境走结构化错误分支）、安装/卸载脚本与主进程/preload/设置页/双语文案接线断言、设备身份服务在线探测接线 |
| `verify-qr.mjs` | 6 | 二维码编码器独立复核：独立解码器对编码结果逐位还原（版本 1–10 容量边界 21 组 round-trip、版本选择与尺寸匹配、真实信令 URL、多字节 UTF-8、空文本），Reed-Solomon 码字整除校验（(data||ec) 对生成多项式取模为 0），功能区结构断言（寻像/时序/恒暗模块），超容量抛 QR_TOO_LONG |
| `verify-prelogin.mjs` | 22 | 登录前看画面：进程内真实信令服务 + 真实服务进程（`--prelogin`）：设备注册能力位、无人值守正向建会话、中继 JPEG 帧完整性（SOI/EOI 与尺寸）与帧率、session-end 后停帧、sessionId 重放/无效证明×5/连续失败锁定/配对码模式拒绝、服务源码与构建/安装脚本/verify 链接线断言；沙箱/无头环境采集走 capture-unavailable 降级分支、登录前 SAS 经 relay-data 到达服务执行 SendSAS、非 SAS 控制消息忽略、登录前事件写入服务日志文件（`--log` 指定路径，注册成功与 SAS 代发断言）、登录前画质档位经 quality-set 热调整（sharp 映射宽 1600 断言）；沙箱内 21 项 |

信令服务环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ORANGE_HOST` | `0.0.0.0` | 监听地址 |
| `ORANGE_PORT` | `7480` | 监听端口 |
| `ORANGE_ACCESS_TOKEN` | 空 | 设置后客户端必须携带相同令牌 |
| `ORANGE_RATE_LIMIT` | `120` | 单连接每秒消息数，`0` 关闭 |
| `ORANGE_INVITE_LIMIT` | `10` | 单设备每分钟邀请数，`0` 关闭 |
| `ORANGE_TLS_CERT` / `ORANGE_TLS_KEY` | 空 | 齐备时以 wss 启动（生产部署见 [DEPLOYMENT.md](./DEPLOYMENT.md)） |
| `ORANGE_TURN_SECRET` | 空 | 设置后启用 `/turn-credentials` 临时凭据签发（coturn `--static-auth-secret` 填同值） |
| `ORANGE_TURN_URLS` | 空 | 逗号分隔的 TURN 服务器地址，随临时凭据下发给客户端 |
| `ORANGE_TURN_TTL` | `43200` | 临时凭据有效期（秒） |

健康检查：`GET http://127.0.0.1:7480/healthz`（TLS 模式用 `https://`），返回 `{ status, devices, sessions, secured, tls }`，不回显令牌。

## 调试建议

1. 先启动信令服务，确认 `/healthz` 返回 200。
2. 客户端标题栏右侧的状态徽标显示信令连接状态。
3. 调试 WebRTC 可在 `chrome://webrtc-internals` 查看候选与码率。
4. 主进程日志输出到启动终端；渲染进程日志使用开发者工具。
5. 启用 `ORANGE_ACCESS_TOKEN` 后，客户端须在「设置 → 信令服务」填写相同令牌并点击「应用凭据并重连」。

## 代码约定

- 全部源码使用 TypeScript strict 模式，禁止隐式 `any`。
- 跨包共享的类型必须放在 `packages/shared`，不得在客户端与服务端各写一份。
- IPC 通道名统一使用 `IpcChannel` 常量。
- 组件只通过 Pinia store 访问服务，不在视图中直接操作 WebSocket 或 RTCPeerConnection。
- 相对导入使用 `.js` 后缀，与 NodeNext 输出保持一致。
- UI 文案通过 `renderer/i18n` 词典管理，内置简体中文与英文，跟随系统或手动切换；主进程托盘/隐私屏文案走 `main/i18n` 同步切换。
- 纯逻辑（证明校验、画质决策）放在 `shared` 且不依赖 DOM/Electron，便于 Node 侧直接验证。

## 验证清单

本轮已在本机用**两个真实 Electron 实例 + 真实信令服务**完成联调。状态含义：
「已确认」= 命令输出或真机自动化断言通过；「待人工目视」= 需要人看画面 / 目录 / 多屏 / 弱网操作。

### 已确认（自动化 / 真机断言）

| # | 项目 | 证据 |
| --- | --- | --- |
| 1 | `npm run typecheck` 无错误 | 三包 strict 模式 exit 0 |
| 2 | `npm run build` 全部成功 | 主进程 / 预加载 / 渲染层产物齐全 |
| 3 | `npm run verify` 583 项全部通过 | 21 个脚本，0 失败 |
| 4 | 信令服务健康检查通过 | `/healthz` 返回 `{status:"ok",devices:0,sessions:0}` |
| 5 | 两台客户端可互相发现 | 真机两端设备列表互含对方，信令状态均为 connected |
| 6 | 配对码错误时连接被拒绝 | 真机：被控端弹窗 → 点允许 → 拒绝；服务会话数 0，控制端提示「配对码不正确」 |
| 14 | 双端 SAS 一致且显示端到端加密 | 真机两端均为 `944483`，`encrypted=true`（算法一致性另由 verify-crypto 的 16 项覆盖） |
| 17 | 连接策略 / 画质偏好持久化 | 真机改 `preference=relay`、`profile=sharp`，重载后仍生效 |
| 19 | 令牌认证：错误令牌拒绝、正确令牌可发现 | 独立真实服务进程：错误 code 1010，正确注册并可发现对端 |
| 20 | 设备组隔离与跨组邀请拒绝 | 其他组列表不含本组设备；跨组邀请 code 1010 |
| 21 | 无人值守正确免确认 / 错误拒绝 / 5 次失败锁定 5 分钟 | 真实 `AccessGuard` 经服务转发决策：`ok` / `invalid-proof` / `locked` |
| 22 | 无人值守证明不可复用 | 同一 sessionId 二次校验返回 `replayed` |
| 24 | 任一端断开后状态归零 | 真机两端 `state=idle`，服务 `sessions=0` |
| 7 | 画面通道建立且非黑屏 | 真机 P2P `video.srcObject` 存在，分辨率 1920×1080；从真实视频帧采样到高亮测试靶子（亮度占比 > 0.90） |
| 18 | Windows 键鼠实际注入 | 真机远端会话：光标移动到目标物理坐标，鼠标按下/抬起/点击/滚轮均被被控端 DOM 接收，键盘输入 `abc`；150% DPI 下通过 |
| 8 | 文件实际落盘 | 真实双端发送 256 KiB 文件，接收路径存在、逐字节一致、SHA-256 一致，发送端按落盘回执完成 |
| 9 / 16 | 跨设备文本 / PNG 剪贴板同步 | 双向会话消息到达状态均确认，PNG 经系统剪贴板回读成功 |
| 10（部分） | 多显示器源选择 | 稳定 `displayId` 选择与 2560×1440 原始分辨率捕获由 7 项自动化覆盖；当前真机仅单屏 |
| 11 | P2P 失败自动降级中继 | 强制 ICE relay 且无 TURN，约 9.8 秒双端进入中继，1280×720 中继画面非黑屏 |
| 12 | 中继下画面帧、文件分片、剪贴板经服务转发 | 真实服务转发断言通过；中继数据增加限速队列与背压，避免默认限流丢包 |
| 13 | 中继回切 P2P | 手动触发直连升级，双端模式切回 P2P；切换期间文件按分片位图续传 |
| 15 | 暂停 / 续传 UI | 真实点击暂停与续传，记录出现「已暂停 · 可续传」，最终落盘逐字节一致 |
| 23 | 弱网 / 中继动态画质 | 1 秒采样；清晰偏好在中继下降到均衡档，恢复 P2P 后按 4 次样本滞回升档，UI 同步显示 |
| 25 | 首次配对后自动记住设备 | 加密会话内交换 32 字节密钥；重启后仍可验真，重放/篡改被拒，移除即失效（13 项自动化） |
| 26 | 后台常驻、托盘与开机自启动 | 关窗不退出、托盘唤起、Windows/macOS/Linux 登录项与设置页开关 |
| 27 | 手柄键位映射 | 控制端 XInput/通用手柄翻译为键鼠事件，摇杆映射方向键与鼠标（默认关闭） |
| 28 | 写实手绘橘子图标 | `scripts/make-icons.mjs` 从 `icon-master.png`（1024 源图）去水印、洪泛抠底、方形留白、区域均值缩放，产出 32/256/512/1024 PNG 与 7 帧 RGBA ICO，用于窗口/任务栏/托盘/安装包 |
| 29 | 跨设备剪贴板文件与富文本 | 文本、PNG、HTML、文件列表；文件安全落盘并写入系统文件剪贴板 |
| 30 | 手绘橘子图标、多屏负坐标与低延迟 | 72 项用户需求对齐断言全通过，含虚拟屏坐标换算与 8ms/100ms 延迟参数 |
| 31 | 远端音频链路 | 捕获开关/默认开/环回失败回退/144fps 上限共 13 项捕获断言；控制端 recvonly 协商与音量同步 UI |
| 32 | 相对鼠标与高刷档位 | 输入桥接 relmove 命令与 C# 分支断言；15/30/120/144 p2pFps 档位与 LEVEL_ULTRA 50000kbps |
| 33 | 信令 WSS/TLS | verify-wss 6 项：TLS 健康检查、wss 握手注册、明文拒绝、明文模式对照（自签测试证书） |
| 34 | 隐私屏与安装包 | verify-privacy-package 51 项断言（含遮挡窗鼠标点击穿透、主窗口 backgroundThrottling: false、WDA 回读校验与失败时共享屏不加遮挡、捕获源 displayId 统一、防窥双模式、全屏沉浸、国内 STUN）；`package:win` 实际产出 80.5MB NSIS 安装包，win-unpacked 冒烟启动 4 进程正常 |
| 35 | 中英双语界面 | 渲染层/主进程双 i18n 词典（`en.ts` 以 `Record<MessageKey,string>` 编译期防漏键），设置页语言切换即时生效并同步托盘与隐私屏；GUI 联调固定 zh-CN 断言通过 |
| 36 | 自动更新 | electron-updater + GitHub Releases（`publish.provider: github`）；UpdateService 状态机、托盘检查/安装菜单、设置页更新卡片，共 8 项断言；开发模式明确禁用 |
| 37 | 多显示器真机枚举 | `verify:display` 7 项：逐源稳定标识、缩略图、物理边界、真实轨道分辨率一致（当前真机单屏，多屏差异项 SKIP 待现场复跑） |
| 38 | 4K144 超清档与硬件编码 | `ultra` 档（3840 宽 / p2pFps 144 / 50Mbps）、捕获上限 144、H.265/H.264/AV1 编码优先协商、四档自适应；HDR 经核验当前 WebRTC 栈不可行（采集仅 SDR），路线见 ARCHITECTURE 扩展点 |
| 39 | 无感知剪贴板与拖拽即传 | 会话期签名轮询自动双向同步（防回环抑制窗），手动推送/拉取按钮移除；文件拖到画面即发送（最多 8 个）带高亮提示层 |
| 40 | 远程开机（WOL） | verify-wol-turn 前 12 项：魔术包 102B 结构、MAC 归一化、/8 /16 /24 定向广播、注册/断开/清扫的离线 MAC 记忆（TTL 30 天）、wol-request→wol-notify 同组转发、wol-status→wol-result 回执保留代发方身份、在线目标/未登记 MAC/跨组请求三类拒绝；真机代发需目标机开启网卡 WOL 且有同网段在线设备，待现场复跑 |
| 41 | TURN 临时凭据 | verify-wol-turn 后 4 项：HMAC-SHA1 凭据与 coturn use-auth-secret 互操作格式、no-store、令牌 401、超长 deviceId 400、未启用 503 降级；客户端预取缓存与 1.2s 超时降级为代码路径断言 |
| 40 | 游戏键位预设 | `game-presets.ts` 内置通用/FPS/赛车/动作/平台跳跃五套预设，设置页一键套用并保留手柄开关状态 |
| 41 | v0.1.0 发布到 GitHub Releases | `electron-builder --publish always` 产出 `orange-desk-0.1.0-win-x64.exe`（84.5 MiB）+ blockmap + `latest.yml`（SHA-512），tag `v0.1.0` 指向 `6cca776`；客户端 electron-updater 可检测并增量更新（blockmap） |
| 42 | 隐私屏防窥 V2（对标 UU） | WDA 静默失败根因修复：遮挡窗隐藏创建 → `GetWindowDisplayAffinity` 回读校验（PowerShell 输出 `WDA-OK` 才显示）→ 校验失败只遮未共享屏，**控制端永不在远端看到遮挡**；UU 式双模式：隐私屏保（屏保级遮挡页：时钟/渐变/自定义 JPG/PNG ≤5MB）与关闭显示屏（`SC_MONITORPOWER` 2/1，退出会话自动点亮）；被控端工具栏「立即熄屏」 |
| 43 | 全屏沉浸远控（对标 UU） | `window:set-full-screen`/`-get` IPC + preload；会话页 F11 / 双击画面 / 工具栏按钮切换，`body.session-fullscreen` 全局隐藏标题栏，页面头部隐藏、stage 去圆角铺满窗口 |
| 44 | 异地连接与内网穿透文档 | 默认 STUN 换国内可达三件套（miwifi/bilibili/hitv）+ Google 海外兜底；README 新增「异地连接与内网穿透」小节：信令=会合点、中继即穿透、配对码跨网可行、三种无自建服务器路径；ARCHITECTURE 连接择优补同结论 |
| 45 | v0.1.1 发布到 GitHub Releases | tag `v0.1.1` 指向 `646bb58`；资产 `orange-desk-0.1.1-win-x64.exe`（84.5 MiB）+ blockmap + `latest.yml`（SHA-512）；含防窥 V2、全屏沉浸与国内 STUN；仍未签名（cscInfo=null） |
| 46 | 中继增强：音频 / 帧加密 / 帧差跳帧 | verify-relay 20→35 项：PCM16 base64 往返与 3:1 降采样精度、`frameHasChanged` 相同/差异/尺寸不一致三态、`encryptedFrames` 写入 relay-start、加密帧走 `relay-data` 信封带 `encrypted` 标记、积压 >2MB 丢帧保业务数据、store/采集/播放/音量控件源码断言；被控端 AudioWorklet 采集环回声音 → 16kHz PCM 分块走加密数据通道，控制端 ~100ms 抖动缓冲顺序播放；静态画面跳帧 + 2s 心跳兜底 |
| 47 | 会话建立超时兜底（真机配对码测试暴露） | 真机以配对码连正式安装版时反复收到 `reject-busy`：目标端本地 session store 卡在非 idle，拒绝所有新连接（服务端 `/healthz sessions=0`，纯客户端状态机问题）。新增 `INVITE_RESPONSE_TIMEOUT`(30s)/`HOST_CONNECT_TIMEOUT`(30s)：控制端发 invite 后被控端不应答则超时发 `session-cancel` 关闭对方弹窗并 `fail`→复位；被控端接受邀请后收不到 offer/通道建不起则超时释放屏幕捕获并复位；`signaling.on('error')` 对 inviting 控制端 / connecting 被控端即时复位。verify-user-features 69→72 项；新增 `verify:timeout` 双实例真机回归 9/9（含超时复位、弹窗清理、重试建连与 SAS 一致） |
| 48 | 渲染进程崩溃兜底：桌面绝不被隐私屏锁死（「退不出去/只有虚拟屏」审查） | 审查确认此前主进程对渲染层死亡**零处理**（`render-process-gone`/`unresponsive` grep 0 命中），主窗口 `frame:false` + 遮挡窗 `screen-saver` 常置顶——渲染层若在会话中崩溃，用户无任何退出通道。修复三处：①`window.ts` 监听 `render-process-gone`（排除 clean-exit/退出中）与 `unresponsive`（10s 宽限期防误伤），触发即 `onRendererLost`（主进程注入 `privacy.hide()`+托盘刷新）再重载界面，失败则重建窗口，连续恢复上限 3 次；②`WindowClose` 处理器先 `privacy.hide()` 再关窗——后台常驻语义下窗口即会话 UI，窗关遮挡必同步解除；③`Ctrl+Alt+P` 注册失败（被其他程序占用）自动重试 5 次，遮挡页始终显示快捷键提示与默认状态文案（`privacy.hint`/`privacy.status` 落进遮挡页）。verify-user-features 73→78 项 |
| 49 | 锁屏/登录界面/UAC 可控（对标 UU 安全桌面） | ①`ConsoleSessionService` 一次性 PowerShell 探测：自身/控制台会话 id、窗口站、线程/输入桌面、锁定状态、SYSTEM/提权身份，畸形输出保守退化；②输入桥注入改跑专用工作线程并自动跟随输入桌面（400ms 节流，`SetThreadDesktop` 成功才回报），支持 `sas.dll!SendSAS`；③控制端会话工具栏「发送 Ctrl+Alt+Del」经数据通道 `sas` 消息由被控端执行；④设备身份按实测上报 `service`/`secureDesktop` 能力位并经信令服务透传（旧客户端不受影响）；⑤设置页「锁屏/登录界面可控」状态卡 + 重新检测，设备卡片服务化/锁屏标签。verify-secure-desktop 37 项全真机（真实探测、真实桥接进程、真实信令服务），verify-input-bridge 24→26 项 |
| 50 | 连接审计日志（无人值守安全） | 主进程 `AuditLog`（JSONL 追加、2MB 滚动 `.1`、并发串行化、写入失败静默降级）在四个决策点直接记录：无人值守校验裁决（含锁定）、文件落盘、远程开机代发、已记住设备移除；渲染层经白名单 IPC 上报会话建立/结束与文件发送（控制端与被控端各记本机视角）；设置页「连接记录」可查看最近 50 条并清空。verify-audit 23 项（真实读写 + 接线断言） |
| 51 | Windows 服务化第一阶段（登录后代理常驻） | `OrangeDeskService`（SYSTEM 服务 + `--console` 调试模式）经命名管道 `orangedesk-svc` 提供 ping/sas/agent-status/start-agent/stop；登录后自动在用户桌面拉起代理并保活（`WTSQueryUserToken`+`CreateProcessAsUser`，重叠管道实例防竞态）；主进程 SAS 优先经服务代发、不可用回退本地输入桥；设置页显示服务状态；服务在线时设备上报「服务常驻」能力位。安装/卸载为管理员脚本（`scripts/install-service.ps1`、`uninstall-service.ps1`），详见 docs/SERVICE.md。登录前看画面/控制仍未实现。verify-service 27 项（真实编译 + 真实管道往返） |
| 52 | 远程文件管理第一阶段（被控端只读通道） | RemoteFsService 提供目录列表（目录优先排序、parent 面包屑、条目上限截断、空路径枚举驱动器）与文件分片读取（base64、eof/size、参数校验），失败一律返回稳定错误代码不抛出；数据通道新增 s-list/s-list-result 消息，被控端会话 store 收请求后经主进程 FsList/FsReadChunk 读取本机文件系统，preload 暴露 emoteFs。控制端会话页提供「远程文件」面板（驱动器/目录浏览、上一级、刷新、逐文件下载），下载走被控端 stat 校验→`fs-read-result` 应答→既有文件传输通道（12KB 分片、断点续传、SHA-256 落盘回执）发回，发送端抽象为字节源（`sendFromSource` + 256KB 块缓存磁盘源）。verify-remote-fs 34 项（真实目录树/真实磁盘读取/假通道完整发送序列）。界面观感与真机双端下载仍待人工目视。 |

| 53 | 双端联调 verify-joint 开箱即用 | 默认地址无服务且未指定 `ORANGE_LINK_URL` 时自动拉起仓库内临时信令进程（stdio 全 ignore + unref，避免子进程管道句柄吊住父进程事件循环导致不退出），脚本结束前显式 kill 并在 exit 事件兜底；指定外部服务时保持原契约不变。本地实测全链约 10 秒完成：已确认 10 项 / 部分确认 2 项 / 待人工确认 12 项（GUI 目视类）/ 失败 0，附加检查「完整会话信令链路转发」通过；CI（ci.yml）追加 `npm run verify:joint` 步骤 |
| 54 | 网页控制端远程文件管理 | `packages/web` 复用桌面 fs-list/fs-read/fs-read-dir 协议实现目录浏览、单文件下载、文件夹下载（网页端平铺保存为单个文件）、上传到当前浏览目录（file-start 携带 targetDir）与文件夹上传（webkitRelativePath 还原子目录，上限 200）；上传队列串行并等待落盘回执（120 秒放行兜底）。修复 FileList 活动对象陷阱：change 处理器先转数组再清空 input，否则清空后长度归零导致上传静默失败。verify-web 50→55 项 |
| 55 | 远程电源（锁定/关机/重启） | 数据通道新增 `remote-power` 消息；被控端主进程 PowerExecute：锁定走 `rundll32 user32.dll,LockWorkStation`、关机/重启走 `shutdown.exe /s|/r /t 0`（detached+unref），成功记审计（新审计类型 `remote-power`，仅主进程可记）；桌面控制端电源面板（关机/重启 4 秒内二次点击确认），网页控制端电源面板（确认框二次确认）。verify-web 55→57 项、verify-audit 23→24 项 |
| 56 | 网页控制端拖拽即传 | 对标桌面端：文件拖到远端画面 dragover 高亮「松开即发送文件」、drop 后经既有分片队列发送（上限 8 个）；verify-web 以页面内合成 DataTransfer/DragEvent 断言高亮出现清除与分片完整到达，57→59 项 |
| 57 | 断开后锁定本机（对标 UU） | 被控端设置项 `lockAfterSession`（默认关，localStorage 持久化）；已建立会话结束（reset 且曾 connected）时经轮 55 的 PowerExecute 通道锁定本机；设置页开关与双语文案。verify-user-features 92→96 项 |
| 58 | 设备页网页控制端二维码（对标 UU 手机扫码） | 桌面设备页新增「网页控制端二维码」入口：零依赖 QR 编码器 `services/qr-code.ts`（字节模式、纠错等级 M、版本 1–10，GF(256) Reed-Solomon + BCH 格式/版本信息 + 掩码罚分择优），把设置中的信令地址（ws 自动转 http）渲染成 canvas 二维码，手机浏览器扫码即打开信令服务托管的网页控制端，无需安装 App；超容量（213 字节以上）明确提示。verify-qr 6 项（独立解码器 + RS 整除校验 + 结构断言）、verify-user-features 96→101 项 |
| 59 | 服务侧屏幕采集通道（登录前画面通道第一步） | OrangeDeskService 新增 `capture-frame` 命令：GDI 显示级抓取物理屏幕（CreateDC("DISPLAY") 读显示表面、与调用方所在会话无关，设计上登录界面/UAC 安全桌面内容同样可见），top-down 32 位 DIB → 宽超 1920 等比缩小 → JPEG 质量 80 → base64 经管道返回；采集不可用（无物理屏/受限环境）返回结构化错误，不崩溃不断连。实现细节：JavaScriptSerializer 会把 byte[] 序列化为数字数组，需显式 Convert.ToBase64String；管道序列化长度上限放宽至 16MB。verify-service 27→31 项（真实编译 + 真实管道往返 + 采集真实往返；沙箱/无头环境走错误分支）。登录前看画面/控制还差服务侧信令连接与帧转发、登录前输入注入两步 |
| 60 | 登录前看画面（服务直连信令 + 无人值守鉴权 + 中继转发） | 新增 `PreloginAgent.cs`：`--prelogin` 模式下服务以桌面 deviceId 直连信令服务（ClientWebSocket，hello/ping/断线退避重连），扫描用户 `AppData\Roaming` 取最近写入的 identity.json/access.json 作为设备身份与凭据；无人值守鉴权复刻桌面 AccessGuard 语义（HMAC-SHA256 会话绑定证明、常量时间比较、失败 5 次锁定 5 分钟、sessionId 防重放且重放不计失败）；仅接受 unattended 邀请，session-accept 后控制端发 relay-start 时经 GDI 采集（1280 宽/JPEG 65/3fps）发 relay-frame，采集不可用回 relay-stop(capture-unavailable)；与桌面代理复用同一 deviceId，代理上线注册后信令以 4001 踢掉服务连接即让位，服务模式下代理退出（用户注销）自动恢复；生产配置 `C:\ProgramData\OrangeDesk\service.json`（默认关闭，install-service.ps1 -EnablePrelogin 写入）。控制端零改动：明文 relay-frame 经 P2P 超时降级后直接上屏（起播约 8 秒）。采集核心抽为 ScreenCapture 静态类与 capture-frame 管道命令共用。verify-prelogin 17 项（进程内真实信令 + 真实服务进程；真实帧路径与降级路径均绿） |
| 61 | 登录前 SAS 代发与会话页仅看横幅（轮 Q） | 登录前看画面补上关键交互：控制消息仅放行 `{kind:'sas'}`——服务以 SYSTEM 身份经 sas.dll!SendSAS 代发 Ctrl+Alt+Del（登录界面/锁屏触达的既有验证路径），其余 input/file/clipboard 消息忽略（仅看画面）；控制端无 ECDH 时 SecureChannel 本就走明文兜底，relay-data 明文直达服务。会话页对登录前设备（service=true 且 remoteControl=false）显示「登录前看画面：仅观看，键鼠/文件/剪贴板不可用，可发送 Ctrl+Alt+Del」横幅（双语文案）。verify-prelogin 17→19 项（SAS 代发执行断言 + 非 SAS 消息忽略断言，真实帧路径与降级路径均绿）、verify-user-features 101→104 项（横幅接线与双语文案断言） |
| 62 | 服务事件日志、service.json 调优与全链审计（轮 R） | PreloginAgent/OrangeDeskService 新增 `--log` 参数与 service.json 可选字段 `logPath`：配置后服务与登录前事件（启动、注册成功、SAS 代发、停止、管道异常）以 UTF-8 追加写入日志文件，超 1 MB 删除重开、写入失败静默（不配置则仅控制台输出）；service.json 支持可选调优字段 `maxFrameWidth`/`quality`/`maxFps`（默认 1280/65/3，非法值忽略保持默认），install-service.ps1 仍只写基础四字段；uninstall-service.ps1 卸载时删除 service.json。verify-prelogin 追加日志文件断言（19→20，沙箱内 19）。全链审计：以 Electron 代 Node 完整执行 `npm run verify` 等价链（shared/signaling tsc + desktop electron-vite 构建 + 21 个 verify 脚本按 package.json 顺序 fail-fast）全绿。总计数修正为 565：此前文档头部 559 与明细表合计不一致、README 覆盖清单三处数字过时且漏 Windows 服务化与远程文件管理两行，一并修正 |
| 63 | 登录前设备直连中继快速路径（轮 S） | 登录前设备只由服务转发画面、不参与 ICE/DTLS，P2P 永远不可达，而控制端此前每次起播都白等 8 秒直连超时再降级中继。shared 新增谓词 `isPreloginDevice`（service=true 且 remoteControl=false）：桌面端 session-accept 对登录前目标（允许中继时）直接 `activateRelay`、不建 peer，也不调度 20 秒直连升级；网页控制端 `onAccepted` 同样直接中继（`isPreloginTarget` 判定）；SessionView 横幅复用同一谓词。登录前起播从约 8 秒缩短到会话建立后立即出画。verify-user-features 104→108 项（谓词定义与判定、桌面/网页快速路径与升级抑制断言）；verify-web 59/59 无回归 |
| 64 | 登录前画质档位热调整（轮 T） | 登录前采集参数此前只能改 service.json 重启服务（v1 限制「低帧率/1280 宽/低质量」）。控制端零改动：会话页画质下拉本就发 `{kind:'quality-set', profile}`，登录前会话经明文 relay-data 直达服务；PreloginAgent 的 HandleRelayData 在 SAS 之外放行 quality-set，按保守映射热调整采集参数（宽×质量×帧率：smooth 960/50/2、balanced 1280/65/3、sharp 1600/72/5、ultra 1920/80/8，另做区间夹取防御），CaptureLoop 帧率改为每轮读取、下一帧生效，调整写入服务事件日志。verify-prelogin 20→22 项（quality-set 热调整端到端断言 + 源码映射断言；沙箱内 21、沙箱外 22 全绿，真实帧路径复验） |
| 65 | 断线自动恢复（轮 U） | 此前被控端断网/进程退出时服务端终结会话，控制端复位回列表、需手动重连（UU 的稳定性卖点是自动恢复）。现桌面与网页控制端记住最近一次连接发起的设备与凭据：收到无用户主动断开原因（user-ended/user-disconnect）的 session-end 时自动用原凭据重邀（新 sessionId、新 HMAC 证明；无人值守/已记住设备被控端自动接受，配对设备需被控端重新确认），最多 3 轮、每轮等信令重连与邀请应答各 15 秒，轮数用尽提示手动重试；中继模式下检测到断线立即启动恢复（画面通路即信令连接），P2P 模式媒体不经信令不拆除；手动挂断标记用户主动断开原因并中止恢复、清除凭据。桌面会话页显示重连横幅（双语文案），网页端经 onReconnecting 回调 toast 提示。verify-user-features 108→115 项（桌面/网页接线、横幅与双语文案断言）、verify-web 59→63 项（端到端：被控端异常终止后自动重邀恢复、重回中继连接、新会话重建加密通道、用户主动断开不重连） |
| 66 | 恢复链路稳健性加固（轮 V） | 轮 U 的断线自动恢复有两处边界缺陷：①控制端发出恢复邀请后放弃（15 秒无应答）时只复位本机，被控端确认弹窗悬挂，用户稍后点「允许」会被控端卡在 connecting 等待不会到来的 offer（30 秒超时才释放）；②恢复邀请被明确拒绝/取消或服务端直接错误时，控制端仍空等到应答超时，具体原因被通用「自动重连失败」文案覆盖。修复（桌面与网页同构）：恢复过程中出现 session-reject/session-cancel/服务端错误（inviting）/fail 确定性失败立即中止恢复循环并保留本轮具体错误；应答超时放弃时先经 session-cancel 请服务端清理会话并关闭被控端弹窗再复位。verify-user-features 115→120 项（双端快速失败与放弃清理接线断言）、verify-web 63→70 项（C4 恢复被拒立即提示原因且 16.5 秒后不被通用文案覆盖；C5 恢复邀请无应答放弃后假被控端收到 session-cancel 且提示手动重试）；verify-session-timeout 9/9 无回归 |
| 67 | 整体 UI 视觉升级（轮 W） | 对齐大厂简洁精致观感的两端统一视觉基线，纯样式层改动（元素 id / i18n 键 / 脚本断言零变化）。桌面端：重建 main.css 设计令牌（冷灰底 #f5f6f8、白卡片、品牌橙 #f97316 收敛到主操作与焦点态、三级阴影、细滚动条、全局 focus-visible 焦点环）；页签与窗口控制按钮精修；设备卡片悬停浮起、本机设备卡片品牌橙淡渐变突出、已记住设备在线绿点带光晕；连接对话框凭据模式改分段控件（白色选中块 + 品牌橙文字）；设置页复选框经 appearance:none 重绘为 iOS 风格滑动开关、审计列表加悬停态；会话页工具栏、聊天本人消息底色、远程文件行悬停、传输进度条胶囊化、登录前横幅暖色底。网页端：重写深色主题样式（顶栏毛玻璃吸顶 + 品牌 logo、状态徽章语义色软底、输入框 16px 避免 iOS 聚焦自动放大、按钮 40px 触控目标与按压缩放、安全区底部留白、toast 入场动画与阴影、连接设置自定义展开箭头、焦点环），并清理 pairing 区块后多余的闭合标签。回归：verify-user-features 120、verify-privacy-package 53、verify-file-transfer 18、verify-relay 35、verify-remote-fs 42、verify-audit 24、verify-service 31、verify-web 70 全数通过，vue-tsc 与双端构建无错误 |
| 68 | 连接会话稳定性修复（轮 X） | 修复局域网网页端配对连接「被控端点击允许后显示会话不存在」的根因与两处状态残留。根因（服务端竞态）：同一设备标识重新注册时（网页端刷新页面、断线重连），register 会替换登记并关闭旧连接，但旧连接的 close 事件迟到，handleDisconnect 无条件按 deviceId 删除登记并终结进行中会话——新连接刚建立即被误删，被控端应答找不到目标被静默丢弃或会话先行终结，表现为「会话不存在」或双方状态错乱；现 handleDisconnect 清理前校验设备登记仍指向当前 socket，新连接已接管时跳过。状态残留：被控端本机信令断开后会话已被服务端终结但确认弹窗悬挂，重连后点「允许」会应答已死会话——现断开即关闭弹窗并提示信令未连接；邀请超时对已终结会话补发 session-cancel 收到的「会话不存在」回执会覆盖更具体的提示——桌面与网页两端均标记超时取消，遇 SessionNotFound 不再覆盖既有提示。增强：设备断线终结会话时 session-end 携带 reason=peer-disconnected；服务端新增会话/设备生命周期与错误回执诊断日志（注册、邀请、应答、结束、断线、错误回执），再出现「会话不存在」可立即定位。另修复 verify-session-timeout 的 CDP 端口 9222/9223 与开发/验收桌面实例冲突（改 9322/9323，避免脚本 CDP 操作落到真实实例污染其 localStorage）。回归：verify-signaling 24、verify-access 28、verify-transfer 5、verify-user-features 120、verify-relay 35、verify-prelogin 22、verify-web 70、verify-session-timeout 9 全数通过，vue-tsc 与双端构建无错误 |
| 69 | 托盘掉线修复与会话报错加固（轮 Y） | 修复真机验收发现的「最小化到托盘后设备检测不到在线」：根因是被控端点 × 直接销毁窗口，而信令连接与心跳都在渲染进程里，窗口销毁即信令断连、设备在控制端显示离线（window-all-closed 空处理让进程留在托盘，但注释声称的「渲染进程与网络信令保持运行」与实际不符）；现主窗口 close 事件拦截改为隐藏（× 等价最小化到托盘，托盘菜单退出经 before-quit 置位后才放行真实关闭），与「关窗不退出、后台可被连接」的设计意图一致。实测：隐藏后渲染进程计时器全速运行（backgroundThrottling:false 生效）、心跳正常，托盘驻留 8 分钟以上无心跳超时清扫、设备始终在线，托盘唤起恢复正常。会话报错加固（潜在泄漏）：RelaySession 内部有泵送循环（每 100ms 批量发送队列消息），网页端 reset() 只置 relay=null 而未调用 release()（桌面端复位一直有 release），会话结束后队列里未发送的消息可能继续以旧 sessionId 触发 relay-data；现 reset() 先 relay?.release()（本地清队列与泵定时器、不向对端发消息）再丢弃引用（后经轮 70 逐消息日志查证，用户当时看到的连环报错实为非安全上下文密钥失败所致，本项为同类潜伏问题修复）。服务端诊断日志增强：全部日志带毫秒时间戳；断线记录 WS 关闭码与原因（1006 异常断开、4001 被新连接顶替、4002 心跳超时、4004 注册超时）；会话/协商/中继控制类消息逐条追踪（类型+发送方+sessionId，排除 ping/relay-data 等高频类型）；设备注册记录对端地址；心跳超时清扫显式记日志。回归：verify-signaling 24、verify-web 70、verify-user-features 120 全数通过，vue-tsc 与双端构建无错误 |
| 70 | 网页控制端非安全上下文可用与死会话消息洪流根治（轮 Z） | 「会话不存在」连环报错的真正根因：以 HTTP 局域网 IP 访问网页控制端属非安全上下文，浏览器不提供 crypto.subtle——被控端应答后 5ms 内 announceKey 的 ECDH 生成即抛 TypeError，fail() 终结会话（日志可见 session-end 紧随 session-accept），但 onAccepted 未中止，继续 createPeer/createOffer 并以空 sessionId 发出 signal-offer 与随后约 3 秒的 signal-ice（ICE 候选收集），服务端对每条回「会话不存在」，形成用户看到的连环报错；被控端随后发出的 session-key 也因会话已死收到「会话不存在或对方已离线」。修复：①SessionCrypto 新增禁用模式——禁用后 waitReady 立即返回（避免明文兜底每条消息白等 4 秒握手超时）、initialize 明确拒绝；②网页控制端构造时检测 crypto.subtle 缺失即自动禁用（数据走明文兜底；P2P 数据通道仍有 DTLS 线路加密，仅中继降级时服务端可见内容），announceKey 跳过密钥公告并返回成功；③announceKey 改为返回布尔，onAccepted 收到 false（会话已被 fail 终结）立即中止建连，createPeer 增加空 sessionId 守卫——根治死会话消息洪流；④明文模式下忽略被控端 session-key（无法导入派生，不得失败会话）；⑤SecureChannel 的「加密协商未完成，本次数据以明文发送」错误回调在禁用模式下不再触发（网页端该回调接到会话失败处理，会误杀会话；桌面端接线为错误提示不受影响，保持原样）。已知限制：明文模式下安全码不显示、被控端→控制端的首批控制消息各有一次 4 秒握手等待（既有设计）；需要端到端加密时应以 HTTPS 或本机 localhost 访问网页端。回归：verify-web 70、verify-user-features 120、verify-relay 35、verify-prelogin 22 全数通过，vue-tsc 与双端构建无错误 |
| 71 | 验收全链路实测与设备列表误导根治（轮 AA） | 用户验收报告「被控端没反应，没弹出允许」「跨设备连接显示会话不存在」。逐消息服务端日志查明：23:41/23:42 两次邀请实为同一台机器的网页发往另一个网页控制端标签页（web→web），并非发给桌面；网页标签页没有 session-invite 处理逻辑，收到邀请毫无反应、30 秒超时——这就是「被控端没反应」的全部真相。用户的另一台电脑从未连接信令服务（日志无第二个远端地址注册，防火墙三配置全关排除拦截），其看到的「会话不存在」是 23:22 旧构建测试的残留印象（轮 70 已根治）。轮 70 修复的首次全链路真机实测：用隐藏 Electron 窗口加载真实网页（http 非安全上下文，与用户条件完全一致）经 CDP 驱动——邀请→桌面弹出「允许连接」→允许→session-key/offer/answer/ICE 全部正常路由、零 1004 错误回执、双方 P2P 直连（桌面端 state=connected/mode=p2p/error=null，encrypted=false 为明文模式设计预期）、断开时 session-end 干净收尾，连续两轮会话全干净。修复①设备列表误导：两端设备列表曾把其他网页控制端标签页渲染成可连接设备；网页端 emitDevices() 过滤 appVersion='web'；桌面端最初在 store 层过滤引入回归——「收到远程连接请求」弹窗与隐私屏依赖 store.findDevice(controllerId) 解析对端名称，过滤后解析不到显示「未知设备」，改为 store 保留、仅 DeviceListView 渲染层过滤，实测弹窗正确显示网页控制端真实名称。修复②网页端身份持久化：loadConfig() 首次打开生成随机 deviceId/名称后从不落盘（saveConfig 仅在「保存设置」按钮调用），导致每次刷新页面都变成新设备——设备列表不断产生幽灵条目、「已记住」的信任设备永远匹配不上（实测同一标签页刷新两次 deviceId 完全不同）；现启动即持久化基础配置（URL 查询参数覆盖按设计仍不落盘），实测刷新前后 deviceId 一致；同浏览器多标签页共享同源身份、后注册者顶替前者（4001），符合「一台设备一个身份」语义。回归：verify-web 70/70、vue-tsc 无错误、web 与桌面端构建正常 |

### 待人工目视

- [ ] 真实两台物理设备、多显示器与负坐标场景的跨屏画面及键鼠命中（单屏环境仅 1 项部分确认）
- [ ] 多显示器真机目视：在多屏机器上复跑 `npm run verify:display`，逐项确认输出的逐显示器清单（画面内容一致、设置页切换屏幕无黑屏、负坐标屏可命中）
- [ ] 复杂 NAT / 丢包环境下的 TURN 质量与长连接稳定性
- [ ] 接收端进程重启后的文件重传流程（当前续传缓存仅保留在接收进程内）
- [ ] 真机手柄按键与摇杆在各游戏/应用中的实际映射效果（默认布局与映射逻辑已自动化覆盖）
- [ ] 隐私屏在双屏真机上的遮挡效果（Windows 捕获排除对远端不可见、旁人看到遮挡页；开启后远端鼠标点击可穿透遮挡窗、中继画面不卡顿——GUI 联调按设计固定关闭隐私屏以避免遮挡干扰）
- [ ] 系统声音在真机双端的实际听到效果（Windows/macOS 环回捕获）
- [ ] NSIS 安装向导与卸载流程的人工走查（安装包已构建并冒烟启动，未安装到系统）
- [ ] 远程文件面板真机双端目视：控制端浏览被控端目录、下载大文件（断点续传与 SHA-256 落盘）、被控端权限不足目录的拒绝提示（读取通道与发送序列已自动化覆盖，界面观感未目视）
- [ ] 设备页二维码真机扫码复验：手机与本机同一局域网、信令地址配成局域网 IP 后，用手机浏览器扫码打开网页控制端（离线环境已完成独立解码器 round-trip、RS 整除与结构校验，未经真实手机/扫码枪复核）

## 已知问题

- **真机联调范围**：两个真实 Electron 实例已覆盖发现、授权、P2P 画面、SAS、Windows 键鼠、文件落盘、双向剪贴板、中继降级/回切、暂停续传与动态画质；联调脚本 `scripts/verify-gui-joint.mjs` 覆盖 15 项断言（最新一轮真机运行：14 项已确认、1 项部分确认、0 失败），剩余人工项见上方。
- **宿主环境变量**：从 Electron 宿主应用内启动会被注入 `ELECTRON_RUN_AS_NODE=1`，`electron` 会退化为纯 Node 并把应用目录当脚本解析，报 `Cannot read properties of undefined (reading 'exports')`。启动前须清除：`env -u ELECTRON_RUN_AS_NODE`。
- **DXGI 警告**：本环境屏幕捕获时出现 `Cannot initialize any DxgiOutputDuplicator`，根因是 `IDXGIOutput1::DuplicateOutput` 返回 `0x80070005`（拒绝访问，常见于 RDP/受限桌面）；Chromium 回退后仍返回 1920×1080 有效画面，真实视频帧采样已确认非黑屏。无可用显示输出的机器仍需改用窗口捕获或提示用户。
- **Windows 输入桥接**：已修复 PowerShell 复杂脚本解析退出问题，改为 C# 常驻桥接并启用 Per-Monitor V2 DPI 感知；150% DPI 下键鼠注入已实测通过。桥接启动改为后台重试（失败最多再试 2 次、间隔 2 秒），不阻塞应用启动；注入线程已在输入桌面上时跳过 `SetThreadDesktop` —— 实测同名桌面切换会让该线程后续 SendInput 全部被拒绝（错误码 5）导致注入静默失效，修复后 GUI 联调 #18 键鼠注入实测通过（移动/按下/抬起/点击/滚轮/键盘全计数）。
- 接入认证为共享令牌，不是按用户账号的 ACL；多租户场景需靠设备组隔离。
- 无人值守派生密钥保存在本机 `userData/access.json`，建议启用磁盘加密。
- Windows 输入桥接依赖 PowerShell 加载 C# 后逐行读取 JSON，鼠标移动做了 16 ms 节流；高频操作延迟高于原生驱动。macOS/Linux 仍需可选 `robotjs`。
- 复杂 NAT 环境建议配置自有 STUN/TURN；「强制经 TURN」策略在未配置 TURN 时无法建立连接。
- 输入坐标按远端画面像素下发，Windows 桥接已处理高 DPI；多显示器与负坐标场景仍需额外实测。
- 接收文件默认保存到系统下载目录；验收或自定义目录可设置客户端 `ORANGE_DOWNLOAD_DIR`。中继业务数据保守限速约 60 条/秒，大文件中继传输速度低于 P2P。
