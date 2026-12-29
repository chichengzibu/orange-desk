/** 设备运行的操作系统。 */
export type Platform = 'windows' | 'macos' | 'linux' | 'harmonyos' | 'unknown'

/** 设备在信令服务中的在线状态。 */
export type DeviceStatus = 'online' | 'offline'

/** 设备支持的能力，连接建立前用于能力协商。 */
export interface DeviceCapabilities {
  remoteControl: boolean
  fileTransfer: boolean
  clipboard: boolean
  /** 是否已启用无人值守访问（由被控端本地配置上报）。 */
  unattended?: boolean
  /**
   * 被控端是否以系统服务方式常驻：开机即在线，不依赖用户已登录。
   * 由服务模式进程上报，用于在设备列表区分「登录前也可控」的机器。
   */
  service?: boolean
  /**
   * 被控端此刻能否触达锁屏 / 登录界面 / UAC 提权所在的安全桌面。
   * 由本机实测 OpenInputDesktop 的结果上报，不凭配置猜测。
   */
  secureDesktop?: boolean
}

/** 注册到信令服务的设备公开信息。 */
export interface DeviceInfo {
  /** 全局唯一且稳定的设备标识，本地生成后持久保存。 */
  id: string
  /** 用户可读的设备名称。 */
  name: string
  platform: Platform
  arch: string
  appVersion: string
  status: DeviceStatus
  /** 最近一次心跳时间戳（毫秒）。 */
  lastSeenAt: number
  capabilities: DeviceCapabilities
  /**
   * 有线网卡 MAC（12 位小写十六进制），供远程开机 WOL 使用。
   * 被控端在线时随注册上报，服务端在设备离线后仍可据此通知同组设备唤醒。
   */
  wolMac?: string
}

/** 本机设备信息，包含不对外公开的配对码。 */
export interface LocalDevice extends DeviceInfo {
  /** 六位数字配对码，仅用于会话授权，不会发送给其他设备。 */
  pairingCode: string
}

/** 创建设备信息时的输入。 */
export type DeviceRegistration = Pick<
  DeviceInfo,
  'name' | 'platform' | 'arch' | 'appVersion' | 'capabilities'
> & { id: string }

/**
 * 是否为登录前看画面的目标设备：被控端以系统服务常驻在线（service=true）
 * 但用户尚未登录（remoteControl=false）。此时只有服务能转发画面与代发 SAS，
 * 不参与 ICE/DTLS，P2P 永远不可达——控制端应跳过直连等待直接走中继。
 */
export function isPreloginDevice(caps?: DeviceCapabilities | null): boolean {
  return Boolean(caps?.service) && caps?.remoteControl === false
}
