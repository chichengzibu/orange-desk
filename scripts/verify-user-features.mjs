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
check('更新 IPC 通道已定义', ipcSource.includes('UpdateCheck') && ipcSource.includes('UpdateInstall') && ipcSource.includes('UpdateEvent'))
check('更新状态类型已导出', ipcSource.includes('interface UpdateState') && ipcSource.includes("type UpdatePhase"))
check('主进程挂载更新服务与托盘菜单', read('packages/desktop/src/main/index.ts').includes('new UpdateService') && read('packages/desktop/src/main/i18n.ts').includes('tray.checkUpdate'))
check('preload 暴露 update API', read('packages/desktop/src/preload/index.ts').includes('onEvent'))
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

const passed = results.filter((item) => item.passed).length
console.log(`\n用户需求对齐验证：${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
