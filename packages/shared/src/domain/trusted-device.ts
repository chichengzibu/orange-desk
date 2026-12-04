/**
 * 端对端记住的设备：首次配对授权后在本机长期保存，
 * 程序后台运行期间随时可连接，无需每次输入配对码或口令。
 */
export interface TrustedDevice {
  /** 对端设备 id。 */
  id: string
  name: string
  platform: string
  /** 与会话绑定的 HMAC 共享密钥（base64），绝不经过信令服务明文传输。 */
  secret: string
  /** 首次建立信任的时间戳。 */
  pairedAt: number
  /** 最近一次成功连接的时间戳。 */
  lastConnectedAt: number
  /** 对端最近上报的唤醒 MAC，用于对方离线时远程开机。 */
  wolMac?: string
}

/** 暴露给渲染层的摘要，不含密钥内容。 */
export type TrustedDeviceSummary = Omit<TrustedDevice, 'secret'>
