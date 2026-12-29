import { DEFAULT_SIGNALING_URL } from '@orange-desk/shared'

/** 网页控制端的全部本机配置；只存 localStorage，不上传。 */
export interface WebConfig {
  /** 信令服务地址（ws:// 或 wss://）。 */
  serverUrl: string
  /** 可选的服务接入令牌。 */
  token: string
  /** 设备组 ID；空表示默认组。 */
  groupId: string
  /** 本控制端在设备列表中显示的名称。 */
  deviceName: string
  /** 本机稳定设备标识，首次打开生成后持久保存。 */
  deviceId: string
}

const CONFIG_KEY = 'orangedesk.web.config'

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // 老浏览器兜底：时间戳 + 随机段，只需本机唯一。
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function defaults(): WebConfig {
  return {
    serverUrl: defaultServerUrl(),
    token: '',
    groupId: '',
    deviceName: `网页控制端-${Math.floor(1000 + Math.random() * 9000)}`,
    deviceId: randomId(),
  }
}

/** 由信令服务托管时默认连回同一地址；本地直接打开产物文件时回退默认地址。 */
function defaultServerUrl(): string {
  if (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:')) {
    return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`
  }
  return DEFAULT_SIGNALING_URL
}

export function loadConfig(): WebConfig {
  const base = defaults()
  try {
    const raw = localStorage.getItem(CONFIG_KEY)
    if (!raw) return base
    const parsed = JSON.parse(raw) as Partial<WebConfig>
    return {
      // 设备标识一旦生成必须保持稳定，缺失或损坏时回退到新值。
      deviceId: typeof parsed.deviceId === 'string' && parsed.deviceId ? parsed.deviceId : base.deviceId,
      serverUrl: typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim() ? parsed.serverUrl.trim() : base.serverUrl,
      token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
      groupId: typeof parsed.groupId === 'string' ? parsed.groupId.trim() : '',
      deviceName: typeof parsed.deviceName === 'string' && parsed.deviceName.trim() ? parsed.deviceName.trim() : base.deviceName,
    }
  } catch {
    return base
  }
}

export function saveConfig(config: WebConfig): void {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config))
}
