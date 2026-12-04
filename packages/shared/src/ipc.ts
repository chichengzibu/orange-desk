/** 主进程与渲染进程之间的 IPC 通道名称。 */
export const IpcChannel = {
  DeviceGetLocal: 'device:get-local',
  DeviceRename: 'device:rename',
  DeviceRegenerateCode: 'device:regenerate-code',
  InputAvailable: 'input:available',
  InputInject: 'input:inject',
  AppGetInfo: 'app:get-info',
  WindowMinimize: 'window:minimize',
  WindowMaximize: 'window:maximize',
  WindowClose: 'window:close',
  WindowSetFullScreen: 'window:set-full-screen',
  WindowFullScreenGet: 'window:full-screen-get',
  DesktopGetSources: 'desktop:get-sources',
  AccessGetStatus: 'access:get-status',
  AccessConfigure: 'access:configure',
  AccessDisable: 'access:disable',
  AccessVerify: 'access:verify',
  TrustedList: 'trusted:list',
  TrustedGrant: 'trusted:grant',
  TrustedLearn: 'trusted:learn',
  TrustedHas: 'trusted:has',
  TrustedGetSecret: 'trusted:get-secret',
  TrustedVerify: 'trusted:verify',
  TrustedTouch: 'trusted:touch',
  TrustedRemove: 'trusted:remove',
  TrustedSetWakeMac: 'trusted:set-wake-mac',
  ClipboardRead: 'clipboard:read',
  ClipboardWrite: 'clipboard:write',
  ClipboardSignature: 'clipboard:signature',
  WolSend: 'wol:send',
  FileSave: 'file:save',
  ShellOpenExternal: 'shell:open-external',
  WindowHideToTray: 'window:hide-to-tray',
  PrivacySet: 'privacy:set',
  PrivacyGet: 'privacy:get',
  PrivacyScreenOff: 'privacy:screen-off',
  DialogPickImage: 'dialog:pick-image',
  AutoLaunchGet: 'auto-launch:get',
  AutoLaunchSet: 'auto-launch:set',
  LocaleSet: 'locale:set',
  UpdateCheck: 'update:check',
  UpdateGet: 'update:get',
  UpdateInstall: 'update:install',
  UpdateEvent: 'update:event',
} as const

/** 自动更新阶段：idle 未检查；notAvailable 已最新；downloaded 等待重启安装。 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'notAvailable'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateState {
  phase: UpdatePhase
  currentVersion: string
  availableVersion?: string
  /** 下载进度 0~1；仅在 downloading 阶段有效。 */
  progress?: number
  error?: string
  /** 当前环境是否支持自动更新（仅打包后的正式安装版可用）。 */
  enabled: boolean
}
