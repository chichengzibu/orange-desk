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
| `npm run verify` | 全量构建 + 369 项自动化检查（见下） |
| `npm run verify:joint` | 连接**真实信令服务进程**，双端角色走完整链路并对照验证清单 |
| `npm run verify:gui` | 自动拉起两个 Electron 实例，经 CDP 驱动真实界面完成连接 |
| `npm run verify:timeout` | 独立信令 + 双 Electron 实例：验证邀请无应答 30s 超时自解锁、超时后重试正常建立（9 项） |
| `npm run verify:display` | 拉起一个 Electron 实例，逐显示器枚举真实采集轨道并输出多屏目视清单 |

`npm run verify` 依次执行：

| 脚本 | 项数 | 覆盖内容 |
| --- | --- | --- |
| `verify-signaling.mjs` | 24 | 真实 WebSocket 服务：注册、邀请、ICE、中继、密钥协商、路径升级、加密信封、无人值守凭据与非法会话拒绝 |
| `verify-transfer.mjs` | 5 | base64、分片与重组编解码 |
| `verify-capture.mjs` | 13 | 多显示器稳定 ID 选择、原始分辨率捕获、无效源与无有效画面拒绝、系统声音环回捕获开关与 120fps 上限夹取、音频失败回退 |
| `verify-file-transfer.mjs` | 12 | 真实驱动文件收发、原子落盘、逐字节/SHA-256、重名与缺片拒绝、落盘回执 |
| `verify-relay.mjs` | 35 | `RelaySession` 主动/被动激活、数据与帧格式、批次限速、背压、停止与异常处理；加密帧 `relay-data` 路由与 2MB 丢帧、PCM 降采样/往返、帧差三态、中继音频与音量 store 接线 |
| `verify-crypto.mjs` | 16 | ECDH/SAS、AES-GCM 封包、篡改与版本拒绝、`SecureChannel` 顺序还原、并发初始化复用密钥对 |
| `verify-resume.mjs` | 19 | 通道中断、手动暂停、缓存丢失全量重传、逐字节还原与落盘哈希 |
| `verify-input-bridge.mjs` | 24 | Windows 虚拟键映射、命令转换（含相对位移 relmove）、C# 桥接结构与 DPI/SendInput 声明 |
| `verify-access.mjs` | 28 | 接入令牌、设备组隔离、双层限流、会话 id 唯一性、HMAC 证明与 `AccessGuard` 锁定/防重放 |
| `verify-adaptive.mjs` | 29 | 画质档位（含 4K144 超清档）、压力折算、非对称滞回、配置变更与中继收敛 |
| `verify-trusted-device.mjs` | 13 | 已记住设备：密钥交换、持久化、验真、重放与篡改拒绝 |
| `verify-user-features.mjs` | 78 | 手绘橘子图标、自启动、托盘常驻与单实例锁、会话建立超时兜底（邀请无应答走 cancel 收尾、被控端卡 connecting 自解锁、超时后不补发 session-end 防错误文案覆盖）、渲染进程崩溃/无响应兜底（先解除隐私屏遮挡再恢复界面、关窗同步解除遮挡、快捷键注册失败重试、遮挡页快捷键提示）、手柄映射与键位预设、多屏负坐标、低延迟参数、自动更新（electron-updater + GitHub Releases、设置页打开即同步状态）、无感知剪贴板同步、拖拽即传文件、4K144 超清档与硬件编码优先协商 |
| `verify-wss.mjs` | 6 | TLS 证书加载、wss 握手与注册往返、TLS 端口拒绝明文、明文模式对照 |
| `verify-privacy-package.mjs` | 51 | 隐私屏 IPC/遮挡窗/WDA 回读校验/校验失败按主显示器兜底不加遮挡/捕获源 displayId 统一为 Electron 数字 id/鼠标穿透/后台节流/快捷键/自动开关/防窥双模式/自定义屏保图片/全屏沉浸/国内 STUN，electron-builder 目标与图标资产 |
| `verify-wol-turn.mjs` | 16 | 远程开机：魔术包结构、MAC 归一化、定向广播、离线 MAC 记忆、wol-request→wol-notify 转发、wol-status→wol-result 回执、在线/未登记/跨组拒绝；TURN REST：HMAC 凭据签发与校验、令牌 401、超长 400、no-store、未启用 503、username 过期判定 |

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
| 3 | `npm run verify` 369 项全部通过 | 15 个脚本，0 失败 |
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

### 待人工目视

- [ ] 真实两台物理设备、多显示器与负坐标场景的跨屏画面及键鼠命中（单屏环境仅 1 项部分确认）
- [ ] 多显示器真机目视：在多屏机器上复跑 `npm run verify:display`，逐项确认输出的逐显示器清单（画面内容一致、设置页切换屏幕无黑屏、负坐标屏可命中）
- [ ] 复杂 NAT / 丢包环境下的 TURN 质量与长连接稳定性
- [ ] 接收端进程重启后的文件重传流程（当前续传缓存仅保留在接收进程内）
- [ ] 真机手柄按键与摇杆在各游戏/应用中的实际映射效果（默认布局与映射逻辑已自动化覆盖）
- [ ] 隐私屏在双屏真机上的遮挡效果（Windows 捕获排除对远端不可见、旁人看到遮挡页；开启后远端鼠标点击可穿透遮挡窗、中继画面不卡顿——GUI 联调按设计固定关闭隐私屏以避免遮挡干扰）
- [ ] 系统声音在真机双端的实际听到效果（Windows/macOS 环回捕获）
- [ ] NSIS 安装向导与卸载流程的人工走查（安装包已构建并冒烟启动，未安装到系统）

## 已知问题

- **真机联调范围**：两个真实 Electron 实例已覆盖发现、授权、P2P 画面、SAS、Windows 键鼠、文件落盘、双向剪贴板、中继降级/回切、暂停续传与动态画质；剩余人工项见上方。
- **宿主环境变量**：从 Electron 宿主应用内启动会被注入 `ELECTRON_RUN_AS_NODE=1`，`electron` 会退化为纯 Node 并把应用目录当脚本解析，报 `Cannot read properties of undefined (reading 'exports')`。启动前须清除：`env -u ELECTRON_RUN_AS_NODE`。
- **DXGI 警告**：本环境屏幕捕获时出现 `Cannot initialize any DxgiOutputDuplicator`，根因是 `IDXGIOutput1::DuplicateOutput` 返回 `0x80070005`（拒绝访问，常见于 RDP/受限桌面）；Chromium 回退后仍返回 1920×1080 有效画面，真实视频帧采样已确认非黑屏。无可用显示输出的机器仍需改用窗口捕获或提示用户。
- **Windows 输入桥接**：已修复 PowerShell 复杂脚本解析退出问题，改为 C# 常驻桥接并启用 Per-Monitor V2 DPI 感知；150% DPI 下键鼠注入已实测通过。
- 接入认证为共享令牌，不是按用户账号的 ACL；多租户场景需靠设备组隔离。
- 无人值守派生密钥保存在本机 `userData/access.json`，建议启用磁盘加密。
- Windows 输入桥接依赖 PowerShell 加载 C# 后逐行读取 JSON，鼠标移动做了 16 ms 节流；高频操作延迟高于原生驱动。macOS/Linux 仍需可选 `robotjs`。
- 复杂 NAT 环境建议配置自有 STUN/TURN；「强制经 TURN」策略在未配置 TURN 时无法建立连接。
- 输入坐标按远端画面像素下发，Windows 桥接已处理高 DPI；多显示器与负坐标场景仍需额外实测。
- 接收文件默认保存到系统下载目录；验收或自定义目录可设置客户端 `ORANGE_DOWNLOAD_DIR`。中继业务数据保守限速约 60 条/秒，大文件中继传输速度低于 P2P。
