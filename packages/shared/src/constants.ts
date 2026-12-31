/** 默认信令服务地址，开发环境可直接连接本机服务。 */
export const DEFAULT_SIGNALING_URL = 'ws://127.0.0.1:7480'

/** 内嵌信令服务默认端口（安装版无需单独部署信令服务）。 */
export const DEFAULT_SIGNALING_PORT = 7480

/** 局域网信令发现的 UDP 广播端口：各实例周期广播自身信令地址，选举一台主机。 */
export const SIGNALING_DISCOVERY_PORT = 7481

/** 发现广播的协议标识，接收方只处理该标识的数据包。 */
export const SIGNALING_DISCOVERY_MAGIC = 'orangedesk-discovery-v1'

/** 发现广播周期（毫秒）。 */
export const SIGNALING_DISCOVERY_INTERVAL = 2_000

/** 对端广播超过该时长未刷新即视为离线（毫秒）；放宽以容忍广播丢包，避免选举反复横跳。 */
export const SIGNALING_DISCOVERY_TTL = 10_000

/** WebRTC 数据通道名称，双端必须使用同一标识。 */
export const DATA_CHANNEL_LABEL = 'orangedesk-control'

/** 心跳间隔（毫秒）。 */
export const HEARTBEAT_INTERVAL = 20_000

/** 设备被判定离线的心跳超时（毫秒）。 */
export const DEVICE_TIMEOUT = 60_000

/**
 * 默认 STUN 服务器：国内可达的小米/哔哩哔哩/湖南卫视优先，
 * Google 作为海外兜底（国内不可达时仅该条目超时，不影响其余候选收集）。
 */
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.hitv.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
]

/** 连接策略：自动择优 / 仅直连 / 仅中继。 */
export type ConnectionPreference = 'auto' | 'direct' | 'relay'

/** P2P 建连超时（毫秒），超时后自动降级到中继。 */
export const P2P_CONNECT_TIMEOUT = 8_000

/**
 * 邀请等待超时（毫秒）：控制端发出 session-invite 后，若被控端在此时限内既不
 * 接受也不拒绝（页面卡住、对端信令半开、对方已在别的会话但状态漂移等），
 * 控制端主动结束本次邀请并复位，避免永久停在 inviting 而堆积无应答会话。
 */
export const INVITE_RESPONSE_TIMEOUT = 30_000

/**
 * 被控端建连超时（毫秒）：接受邀请后若迟迟收不到 offer / 建不起通道
 * （控制端掉线、WebRTC 卡死等），被控端主动结束会话释放屏幕捕获，
 * 避免永久停在 connecting 而拒绝后续所有连接。
 */
export const HOST_CONNECT_TIMEOUT = 30_000

/** 中继模式下自动尝试升级为直连的间隔（毫秒）。 */
export const P2P_UPGRADE_INTERVAL = 20_000

/** 一次直连升级尝试的超时（毫秒）。 */
export const P2P_UPGRADE_TIMEOUT = 8_000

/** 连接质量采样间隔（毫秒）：1 秒采样让拥塞响应更快。 */
export const QUALITY_SAMPLE_INTERVAL = 1_000

/** 端到端加密信封版本。 */
export const E2EE_VERSION = 1

/** 会话密钥协商算法标识。 */
export const ECDH_CURVE = 'P-256'

/** AES-GCM 初始向量长度（字节）。 */
export const E2EE_IV_BYTES = 12

/** 加密协商等待上限（毫秒），超时后按明文继续并给出告警。 */
export const E2EE_HANDSHAKE_TIMEOUT = 4_000

// ---------- 接入与无人值守访问 ----------

/** 无人值守访问口令最短长度。 */
export const ACCESS_MIN_SECRET_LENGTH = 8

/** 无人值守证明的域分隔前缀，防止跨协议复用。 */
export const ACCESS_PROOF_CONTEXT = 'orangedesk:unattended:v1'

/** 连续校验失败达到该次数后临时锁定。 */
export const ACCESS_MAX_FAILURES = 5

/** 锁定时长（毫秒）。 */
export const ACCESS_LOCKOUT_MS = 5 * 60_000

/** 防重放集合保留的最近会话数。 */
export const ACCESS_REPLAY_CAPACITY = 512

/** 设备组默认值；同组设备才能互相发现。 */
export const DEFAULT_GROUP_ID = 'default'

/** 单连接消息限流窗口（毫秒）。 */
export const SIGNAL_RATE_WINDOW_MS = 1_000

/** 单连接每窗口允许的消息数。 */
export const SIGNAL_RATE_LIMIT = 120

/** 单设备邀请限流窗口（毫秒）。 */
export const INVITE_RATE_WINDOW_MS = 60_000

/** 单设备每窗口允许的邀请数。 */
export const INVITE_RATE_LIMIT = 10

// ---------- 自适应画质 ----------

/** 画质档位连续同向样本达到该数量后才切换；降档 1 秒即可生效。 */
export const QUALITY_HYSTERESIS_DOWN = 1

/** 升档比降档保守，1 秒采样下 4 秒确认，避免抖动。 */
export const QUALITY_HYSTERESIS_UP = 4
