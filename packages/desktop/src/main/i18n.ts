/**
 * 主进程文案词典（托盘菜单、隐私屏遮挡页、默认设备名、IPC 错误）。
 * 渲染层词典在 src/renderer/i18n，两侧按同一份语言设置各自渲染。
 */
export const MAIN_MESSAGES = {
  'zh-CN': {
    'tray.open': '打开主界面',
    'tray.privacy': '隐私屏（Ctrl+Alt+P）',
    'tray.autoLaunch': '开机自启动',
    'tray.checkUpdate': '检查更新',
    'tray.installUpdate': '安装更新并重启',
    'tray.quit': '退出 Orange Desk',
    'privacy.title': 'Orange Desk 远程会话进行中',
    'privacy.status': '屏幕已被遮挡，会话结束后自动恢复',
    'privacy.hint': '按 Ctrl+Alt+P 可临时切换隐私屏',
    'device.defaultName': '我的设备',
    'device.nameLength': '设备名称长度需在 1 到 32 个字符之间',
    'ipc.deviceIdInvalid': '设备标识无效',
    'ipc.trustedCredentialInvalid': '设备信任凭据无效',
    'ipc.fileSaveRequestInvalid': '文件保存请求格式无效',
    'file.emptyOrTooLarge': '文件数据为空或超过允许大小',
    'file.invalidBase64': '文件数据不是有效的 base64',
    'file.noNameAvailable': '无法分配可用的下载文件名',
    'file.unnamed': '未命名文件',
  },
  en: {
    'tray.open': 'Open main window',
    'tray.privacy': 'Privacy screen (Ctrl+Alt+P)',
    'tray.autoLaunch': 'Launch at sign-in',
    'tray.checkUpdate': 'Check for updates',
    'tray.installUpdate': 'Install update & restart',
    'tray.quit': 'Quit Orange Desk',
    'privacy.title': 'Orange Desk — remote session in progress',
    'privacy.status': 'The screen is covered; it restores automatically when the session ends',
    'privacy.hint': 'Press Ctrl+Alt+P to toggle the privacy screen',
    'device.defaultName': 'My Device',
    'device.nameLength': 'Device name must be between 1 and 32 characters',
    'ipc.deviceIdInvalid': 'Invalid device id',
    'ipc.trustedCredentialInvalid': 'Invalid device trust credential',
    'ipc.fileSaveRequestInvalid': 'Invalid file save request',
    'file.emptyOrTooLarge': 'File data is empty or exceeds the allowed size',
    'file.invalidBase64': 'File data is not valid base64',
    'file.noNameAvailable': 'Could not allocate a download file name',
    'file.unnamed': 'unnamed file',
  },
} as const

export type MainMessageKey = keyof (typeof MAIN_MESSAGES)['zh-CN']
