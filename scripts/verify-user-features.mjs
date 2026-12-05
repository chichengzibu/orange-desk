// 验证本轮交付的写实橘子图标、手柄映射、多屏负坐标、低延迟与剪贴板对齐能力。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}
const read = (relative) => readFileSync(join(root, relative), 'utf8')

// ---- 写实手绘橘子图标 ----
const iconPath = join(root, 'packages/desktop/assets/icon.png')
const icoPath = join(root, 'packages/desktop/assets/icon.ico')
check('窗口图标文件存在', existsSync(iconPath))
if (existsSync(iconPath)) {
  const png = readFileSync(iconPath)
  check(
    '图标为合法 PNG',
    png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  )
  check('图标为 256x256', png.readUInt32BE(16) === 256 && png.readUInt32BE(20) === 256)
  check('图标为 RGBA 透明底', png[25] === 6)
}
check('多尺寸 ICO 存在', existsSync(icoPath))
if (existsSync(icoPath)) {
  const ico = readFileSync(icoPath)
  check('ICO 类型正确', ico.readUInt16LE(2) === 1)
  check('ICO 含 7 种尺寸', ico.readUInt16LE(4) === 7)
}
check('窗口使用图标', read('packages/desktop/src/main/window.ts').includes('icon.png'))
check('托盘使用图标', read('packages/desktop/src/main/index.ts').includes('icon-32.png'))

// ---- 开机自启动与后台常驻 ----
const ipcSource = read('packages/shared/src/ipc.ts')
check('自启动 IPC 通道存在', ipcSource.includes('AutoLaunchSet'))
check('托盘隐藏 IPC 通道存在', ipcSource.includes('WindowHideToTray'))
check('登录项服务已实现', existsSync(join(root, 'packages/desktop/src/main/services/auto-launch.ts')))
check('关闭窗口不再退出进程', !read('packages/desktop/src/main/index.ts').includes('app.quit()\n})'))
check(
  '单实例锁：重复启动唤起已有实例',
  read('packages/desktop/src/main/index.ts').includes('requestSingleInstanceLock') &&
    read('packages/desktop/src/main/index.ts').includes("app.on('second-instance'"),
)
check(
  '会话建立超时兜底：控制端邀请无应答自解锁',
  read('packages/desktop/src/renderer/stores/session.ts').includes('INVITE_RESPONSE_TIMEOUT') &&
    read('packages/shared/src/constants.ts').includes('INVITE_RESPONSE_TIMEOUT'),
)
check(
  '会话建立超时兜底：被控端 connecting 超时释放捕获',
  read('packages/desktop/src/renderer/stores/session.ts').includes('HOST_CONNECT_TIMEOUT') &&
    read('packages/shared/src/constants.ts').includes('HOST_CONNECT_TIMEOUT'),
)
check(
  '服务端拒绝错误即时复位（不再卡在 inviting/connecting）',
  read('packages/desktop/src/renderer/stores/session.ts').includes("signaling.on('error'") &&
    read('packages/desktop/src/renderer/stores/session.ts').includes("role.value === 'controller' && state.value === 'inviting'"),
)
check(
  '邀请超时走 cancel 收尾且不再补发 session-end（防「会话不存在」覆盖提示）',
  read('packages/desktop/src/renderer/stores/session.ts').includes('cancelInviteTimeout'),
)

// ---- 渲染进程崩溃兜底：桌面绝不被隐私屏锁死 ----
const windowSource = read('packages/desktop/src/main/window.ts')
const mainIndexSource = read('packages/desktop/src/main/index.ts')
check(
  '渲染进程崩溃/无响应兜底：先解除遮挡再恢复界面',
  windowSource.includes("render-process-gone") &&
    windowSource.includes("unresponsive") &&
    windowSource.includes('onRendererLost'),
)
check(
  '兜底动作接入隐私屏解除（privacy.hide）',
  mainIndexSource.includes('onRendererLost') && mainIndexSource.includes('privacy.hide()'),
)
check(
  '主窗口关闭前同步解除隐私屏（后台常驻不残留遮挡）',
  /ipcMain\.on\(IpcChannel\.WindowClose, \(\) => \{\s*privacy\.hide\(\)/.test(
    read('packages/desktop/src/main/ipc.ts'),
  ),
)
check(
  '隐私屏快捷键注册失败自动重试（始终保留手动退出口）',
  mainIndexSource.includes('registerPrivacyShortcut'),
)
check(
  '遮挡页显示快捷键提示（本机用户知道如何退出）',
  read('packages/desktop/src/main/services/privacy-cover.ts').includes("msg('privacy.hint')"),
)

// ---- 已记住设备 ----
check('信任设备协议已定义', existsSync(join(root, 'packages/shared/src/domain/trusted-device.ts')))
check('信任设备存储已实现', existsSync(join(root, 'packages/desktop/src/main/services/trusted-device-store.ts')))
check('信令接受 trusted 凭据', read('packages/signaling/src/transport/websocket-server.ts').includes("mode === 'trusted'"))

// ---- 低输入延迟 ----
check('鼠标节流降至 8ms', read('packages/desktop/src/main/services/input-injector.ts').includes('?? 8'))
check('中继发送窗口降至 100ms', read('packages/desktop/src/renderer/services/relay-session.ts').includes('sendIntervalMs = 100'))
check('中继批次降至 10 条', read('packages/desktop/src/renderer/services/relay-session.ts').includes('batchSize = 10'))

// ---- 低延迟高质量画质 ----
check('画质采样提速到 1 秒', read('packages/shared/src/constants.ts').includes('QUALITY_SAMPLE_INTERVAL = 1_000'))
check('降档滞回收紧到 1 次', read('packages/shared/src/constants.ts').includes('QUALITY_HYSTERESIS_DOWN = 1'))
check('P2P 采集按目标动态调帧率', read('packages/desktop/src/renderer/services/capture-service.ts').includes('applyConstraints'))
check('WebRTC 配置保帧率优先', read('packages/desktop/src/renderer/services/peer-session.ts').includes("degradationPreference: 'maintain-framerate'"))

// ---- 多屏负坐标 ----
const { toAbsoluteInput } = await import('../packages/desktop/src/renderer/services/input-mapping.ts')
const mapped = toAbsoluteInput(
  { type: 'mouse-move', x: 640, y: 360, screenWidth: 1280, screenHeight: 720 },
  { x: -1920, y: 0, width: 1920, height: 1080 },
)
check('负坐标副屏中心点换算正确', mapped.x === -960 && mapped.y === 540)
const unchanged = toAbsoluteInput(
  { type: 'mouse-move', x: 10, y: 20, screenWidth: 100, screenHeight: 100 },
  null,
)
check('未选屏时坐标保持不变', unchanged.x === 10 && unchanged.y === 20)
check('屏幕源携带虚拟桌面边界', read('packages/desktop/src/main/ipc.ts').includes('bounds: display'))

// ---- 手柄键位映射 ----
const { DEFAULT_GAMEPAD_MAPPING, GamepadBridge } = await import(
  '../packages/desktop/src/renderer/services/gamepad-bridge.ts'
)
check('手柄默认不干扰普通用户', DEFAULT_GAMEPAD_MAPPING.enabled === false)
check('A 键默认映射空格', DEFAULT_GAMEPAD_MAPPING.buttons[0]?.key === 'space')
check('LT 默认映射鼠标左键', DEFAULT_GAMEPAD_MAPPING.buttons[6]?.button === 'left')
check('左摇杆映射方向键', DEFAULT_GAMEPAD_MAPPING.leftStickAsArrows === true)
check('右摇杆映射鼠标', DEFAULT_GAMEPAD_MAPPING.rightStickAsMouse === true)
check('手柄桥接器可实例化', typeof GamepadBridge === 'function')
check(
  '设置页可配置手柄映射',
  read('packages/desktop/src/renderer/views/SettingsView.vue').includes('settings.sectionGamepad') &&
    read('packages/desktop/src/renderer/i18n/zh-CN.ts').includes('手柄键位映射'),
)

// ---- 自动更新（GitHub Releases） ----
check('更新服务已实现', existsSync(join(root, 'packages/desktop/src/main/services/update-service.ts')))
check(
  '更新服务基于 electron-updater 且仅打包后启用',
  read('packages/desktop/src/main/services/update-service.ts').includes('electron-updater') &&
    read('packages/desktop/src/main/services/update-service.ts').includes('app.isPackaged'),
)
check(
  '更新 IPC 通道已定义',
  ipcSource.includes('UpdateCheck') &&
    ipcSource.includes('UpdateGet') &&
    ipcSource.includes('UpdateInstall') &&
    ipcSource.includes('UpdateEvent'),
)
check('更新状态类型已导出', ipcSource.includes('interface UpdateState') && ipcSource.includes("type UpdatePhase"))
check(
  '主进程挂载更新服务与托盘菜单',
  read('packages/desktop/src/main/index.ts').includes('new UpdateService') &&
    read('packages/desktop/src/main/i18n.ts').includes('tray.checkUpdate'),
)
check('preload 暴露 update API', read('packages/desktop/src/preload/index.ts').includes('onEvent'))
check(
  '设置页打开即同步更新状态（安装版不误报开发模式）',
  read('packages/desktop/src/main/ipc.ts').includes('IpcChannel.UpdateGet') &&
    read('packages/desktop/src/renderer/views/SettingsView.vue').includes('api.update'),
)
check('builder 发布到 GitHub Releases', read('packages/desktop/electron-builder.yml').includes('provider: github'))
check(
  '设置页含自动更新卡片与双语文案',
  read('packages/desktop/src/renderer/views/SettingsView.vue').includes('settings.sectionUpdate') &&
    read('packages/desktop/src/renderer/i18n/zh-CN.ts').includes('settings.updateDownloaded') &&
    read('packages/desktop/src/renderer/i18n/en.ts').includes('settings.updateDownloaded'),
)

// ---- 剪贴板文本 / 文件 / 富文本 ----
const dataChannel = read('packages/shared/src/domain/data-channel.ts')
check('剪贴板协议含富文本字段', dataChannel.includes('html?: string'))
check('剪贴板协议含文件列表', dataChannel.includes('files?: ClipboardFile[]'))
check('主进程读取 HTML', read('packages/desktop/src/main/ipc.ts').includes('clipboard.readHTML()'))
check('主进程写入 HTML', read('packages/desktop/src/main/ipc.ts').includes('clipboard.writeHTML('))
check('文件剪贴板写入系统', read('packages/desktop/src/main/ipc.ts').includes("writeBuffer('FileNameW'"))
check('文件剪贴板复用安全落盘', read('packages/desktop/src/main/ipc.ts').includes('saveReceivedFile('))

// ---- 超清画质档（4K144 / 硬件编码） ----
const accessDomain = read('packages/shared/src/domain/access.ts')
check(
  '存在超清画质档 ultra',
  accessDomain.includes("'ultra'") && accessDomain.includes('LEVEL_ULTRA'),
)
check('超清档 4K 宽 3840', accessDomain.includes('maxWidth: 3840'))
check('超清档 P2P 帧率 144', accessDomain.includes('p2pFps: 144'))
check('采集硬上限提到 144', read('packages/desktop/src/renderer/services/capture-service.ts').includes('CAPTURE_MAX_FRAME_RATE = 144'))
check(
  '自适应最高等级由档位数量推导',
  read('packages/shared/src/utils/adaptive-quality.ts').includes('QUALITY_LEVELS.length - 1'),
)
check('协商优先硬件友好编码 H265/H264', read('packages/desktop/src/renderer/services/peer-session.ts').includes("['video/H265', 'video/H264'"))
check('设置页画质下拉含 ultra 选项', read('packages/desktop/src/renderer/views/SettingsView.vue').includes('<option value="ultra">'))

// ---- 剪贴板无感知自动同步 ----
const sessionStore = read('packages/desktop/src/renderer/stores/session.ts')
check('会话期剪贴板每秒轮询签名', sessionStore.includes('startClipboardSync') && sessionStore.includes('clipboard.signature()'))
check('收到对端内容进入抑制窗防回环', sessionStore.includes('clipboardSuppressUntil'))
check('主进程提供轻量签名通道', read('packages/desktop/src/main/ipc.ts').includes('IpcChannel.ClipboardSignature'))
check('签名类型不含图片负载', dataChannel.includes('hasImage: boolean') && dataChannel.includes('interface ClipboardSignature'))
check('手动剪贴板按钮已移除（改无感）', !read('packages/desktop/src/renderer/views/SessionView.vue').includes('syncClipboard()'))

// ---- 拖拽文件即发送 ----
const sessionView = read('packages/desktop/src/renderer/views/SessionView.vue')
check('远端画面支持拖拽投放', sessionView.includes('@drop="onStageDrop"') && sessionView.includes('onStageDragOver'))
check('拖拽有可视高亮反馈', sessionView.includes('stage-drag-active') && sessionView.includes('dropToSendFiles'))

// ---- 游戏键位预设 ----
check('键位预设库已实现', existsSync(join(root, 'packages/desktop/src/renderer/services/game-presets.ts')))
const { GAME_PRESETS, applyGamePreset } = await import('../packages/desktop/src/renderer/services/game-presets.ts')
check('内置多套键位预设', GAME_PRESETS.length >= 4)
check('FPS 预设 RT 映射鼠标左键射击', applyGamePreset('fps', true)?.buttons[7]?.button === 'left')
check('套用预设保留手柄开关状态', applyGamePreset('racing', false)?.enabled === false)
check('未知预设安全返回空', applyGamePreset('__nope__', true) === null)
check('设置页含预设下拉', read('packages/desktop/src/renderer/views/SettingsView.vue').includes('settings.gamepadPresetLabel'))

const passed = results.filter((item) => item.passed).length
console.log(`\n用户需求对齐验证：${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
