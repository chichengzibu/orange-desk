// 验证被控端隐私屏与 electron-builder 打包分发两条交付链。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}
const read = (relative) => readFileSync(join(root, relative), 'utf8')

// ---- 隐私屏：协议与主进程 ----
const ipcSource = read('packages/shared/src/ipc.ts')
check('隐私屏 IPC 通道已定义', ipcSource.includes('PrivacySet') && ipcSource.includes('PrivacyGet'))
check('隐私屏服务已实现', existsSync(join(root, 'packages/desktop/src/main/services/privacy-cover.ts')))
const cover = read('packages/desktop/src/main/services/privacy-cover.ts')
check('遮挡窗覆盖全部显示器', cover.includes('screen.getAllDisplays()'))
check('遮挡窗置顶且不进任务栏', cover.includes("'screen-saver'") && cover.includes('skipTaskbar: true'))
check('Windows 捕获排除（旁人遮挡远端不见）', cover.includes('SetWindowDisplayAffinity') && cover.includes('19041'))
check('遮挡窗鼠标点击穿透（远端仍可操作）', cover.includes('setIgnoreMouseEvents(true)'))
check('主窗口关闭后台节流（遮挡期间采集不停）', read('packages/desktop/src/main/window.ts').includes('backgroundThrottling: false'))
check('非 Windows 只遮挡未共享屏', cover.includes('capturedDisplayId'))
const mainSource = read('packages/desktop/src/main/index.ts')
check(
  '全局快捷键 Ctrl+Alt+P（注册失败自动重试）',
  mainSource.includes("registerPrivacyShortcut('CommandOrControl+Alt+P')") &&
    mainSource.includes("globalShortcut.register(accelerator, () => privacy.toggle())"),
)
check('退出应用关闭隐私屏', mainSource.includes('privacy.hide()'))
check('托盘菜单含隐私屏开关（i18n 词典）', read('packages/desktop/src/main/i18n.ts').includes('tray.privacy') && mainSource.includes("msg('tray.privacy')"))
const ipcHandlers = read('packages/desktop/src/main/ipc.ts')
check('IPC 处理器转义状态文本', cover.includes('&lt;') || ipcHandlers.includes('statusText.slice(0, 120)'))

// ---- 隐私屏：preload 与渲染层 ----
const preload = read('packages/desktop/src/preload/index.ts')
check('preload 暴露 privacy.set/get', preload.includes('PrivacySet') && preload.includes('PrivacyGet'))
const sessionStore = read('packages/desktop/src/renderer/stores/session.ts')
check('被控端接受会话自动开隐私屏', sessionStore.includes('privacy.set(true'))
check('退出会话自动关隐私屏', sessionStore.includes('privacy.set(false)'))
const settingsStore = read('packages/desktop/src/renderer/stores/settings.ts')
check('隐私屏默认开启且可持久化', settingsStore.includes("orangedesk.privacyScreen") && settingsStore.includes("!== 'off'"))
check('设置页可关闭隐私屏', read('packages/desktop/src/renderer/views/SettingsView.vue').includes('settings.privacyScreen'))
check('会话页可手动切换隐私屏', read('packages/desktop/src/renderer/views/SessionView.vue').includes('togglePrivacy'))

// ---- 隐私屏 V2：WDA 回读校验 + UU 式双模式 + 自定义屏保图片 ----
check('WDA 设置后回读校验（静默失败不再露出遮挡）', cover.includes('GetWindowDisplayAffinity') && cover.includes('WDA-OK'))
check('遮挡窗先隐藏创建、校验后才显示', cover.includes('show: false') && cover.includes('showInactive()'))
check('WDA 校验失败只遮未共享屏', /&&\s*!wdaOk\s*\)/.test(cover) && cover.includes('protectedId'))
check('WDA 失败且无共享屏参数时按主显示器保护', cover.includes('captured || String(screen.getPrimaryDisplay().id)'))
// displayId 必须统一为 Electron display id：Windows desktopCapturer 的 display_id
// （\.\DISPLAY1 风格）与 screen.getAllDisplays() 的数字 id 不同源，混用会让
// 「共享屏不加遮挡」的降级匹配永远失败，遮挡页直接进入远端画面。
check('捕获源 displayId 统一为 Electron display id', ipcHandlers.includes('String(display.id)'))
check('捕获源不再直出 desktopCapturer display_id', !/displayId: source\.display_id \?/.test(ipcHandlers))
check('隐私屏捕获排除失败输出诊断日志', cover.includes('捕获排除校验失败'))
check('关闭显示屏模式（SC_MONITORPOWER）', cover.includes('0x0112') && cover.includes('0xF170') && cover.includes('SendMessageW'))
check('隐私屏退出时点亮屏幕', cover.includes('PWR-DONE') && /hide\s*\(/.test(cover))
check('防窥双模式贯通 IPC（mode 透传）', ipcSource.includes("PrivacyScreenOff: 'privacy:screen-off'") && ipcHandlers.includes("'screenoff'"))
check('preload 暴露 screenOff 与 pickImage', preload.includes('screenOff') && preload.includes('pickImage') && ipcSource.includes("DialogPickImage: 'dialog:pick-image'"))
check('设置页持久化防窥模式与图片', settingsStore.includes('orangedesk.privacyMode') && settingsStore.includes('orangedesk.privacyImage'))
check('会话发起时传入模式与图片', sessionStore.includes('mode: settings.privacyMode') && sessionStore.includes('imagePath'))
check('自定义图片限额（JPG/PNG ≤5MB）', cover.includes('5 * 1024 * 1024') && cover.includes(';base64,'))

// ---- 全屏沉浸模式（对标 UU 全屏远控） ----
check('全屏 IPC 通道已定义', ipcSource.includes("WindowSetFullScreen: 'window:set-full-screen'") && ipcSource.includes("WindowFullScreenGet: 'window:full-screen-get'"))
check('主进程 setFullScreen 隐藏菜单', ipcHandlers.includes('setFullScreen(') && ipcHandlers.includes('setMenuBarVisibility(false)'))
check('preload 暴露 window.setFullScreen/isFullScreen', preload.includes('setFullScreen') && preload.includes('isFullScreen'))
const sessionView = read('packages/desktop/src/renderer/views/SessionView.vue')
check('会话页 F11 + 双击切全屏', sessionView.includes("'F11'") && sessionView.includes('@dblclick="toggleFullscreen"'))
check('全屏时隐藏全局标题栏（body 类）', sessionView.includes("classList.toggle('session-fullscreen'") && read('packages/desktop/src/renderer/assets/main.css').includes('body.session-fullscreen'))
check('全屏样式画面铺满', sessionView.includes('.stage-fullscreen'))

// ---- 国内可达 STUN（无自建 TURN 时的异地穿透体验） ----
const constants = read('packages/shared/src/constants.ts')
check('默认 STUN 以国内服务为主', ['stun.miwifi.com', 'stun.chat.bilibili.com', 'stun.hitv.com'].every((host) => constants.includes(host)))

// ---- 打包：electron-builder 配置与脚本 ----
check('electron-builder 配置存在', existsSync(join(root, 'packages/desktop/electron-builder.yml')))
const builder = read('packages/desktop/electron-builder.yml')
check('应用标识与产品名', builder.includes('appId: org.orangedesk.desktop') && builder.includes('productName: Orange Desk'))
check('Windows NSIS 目标', builder.includes('target: nsis') || builder.includes('- target: nsis'))
check('macOS DMG 目标', builder.includes('dmg'))
check('Linux AppImage 与 deb 目标', builder.includes('AppImage') && builder.includes('deb'))
check('安装包中文快捷方式', builder.includes('shortcutName: Orange Desk'))
const desktopPkg = JSON.parse(read('packages/desktop/package.json'))
check('desktop 打包脚本齐备', ['dist', 'dist:win', 'dist:mac', 'dist:linux'].every((key) => desktopPkg.scripts?.[key]))
check('electron 版本已钉死', desktopPkg.devDependencies?.electron === '34.5.8')
const rootPkg = JSON.parse(read('package.json'))
check('根级 package:* 脚本', ['package:win', 'package:mac', 'package:linux'].every((key) => rootPkg.scripts?.[key]))

// ---- CI/CD 工作流 ----
check(
  'CI 工作流在 Windows 上跑全量验证链',
  existsSync(join(root, '.github/workflows/ci.yml')) &&
    read('.github/workflows/ci.yml').includes('windows-latest') &&
    read('.github/workflows/ci.yml').includes('npm run verify'),
)
check(
  '发布工作流按标签构建三平台并上传 Release',
  existsSync(join(root, '.github/workflows/release.yml')) &&
    (() => {
      const release = read('.github/workflows/release.yml')
      return (
        release.includes("tags: ['v*']") &&
        release.includes('package:win') &&
        release.includes('package:mac') &&
        release.includes('package:linux') &&
        release.includes('GH_TOKEN')
      )
    })(),
)

// ---- 打包图标资产 ----
const ico = readFileSync(join(root, 'packages/desktop/assets/icon.ico'))
check('ICO 为 7 帧', ico.readUInt16LE(4) === 7)
for (const size of [512, 1024]) {
  const png = readFileSync(join(root, `packages/desktop/assets/icon-${size}.png`))
  check(
    `icon-${size}.png 尺寸正确`,
    png.readUInt32BE(16) === size && png.readUInt32BE(20) === size,
  )
}

const passed = results.filter((item) => item.passed).length
console.log(`\n隐私屏与打包验证：${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
