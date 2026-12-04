/**
 * Wake-on-LAN 纯函数工具（Node 与浏览器通用）：
 * MAC 校验/归一化、魔术包构造、从本机 IPv4 推导定向广播地址。
 * 实际 UDP 发送由桌面主进程完成，这里只保证可测试的确定性逻辑。
 */

/** 归一化为 12 位小写十六进制（不含分隔符）的 MAC 校验。 */
export function isValidMac(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{12}$/.test(value)
}

/** 把各种写法的 MAC（冒号/连字符/点分/裸十六进制）归一化为 12 位小写；非法返回 null。 */
export function normalizeMac(value: string): string | null {
  const compact = value.toLowerCase().replace(/[^0-9a-f]/g, '')
  return isValidMac(compact) ? compact : null
}

/**
 * 构造 WOL 魔术包：0xFFFFFFFFFFFF 同步序列 + 目标 MAC 重复 16 次，共 102 字节。
 * 返回 Uint8Array，便于 Node Buffer 与 Web 环境共用。
 */
export function buildMagicPacket(mac: string): Uint8Array {
  if (!isValidMac(mac)) throw new Error('MAC 地址不合法')
  const bytes = new Uint8Array(6 + 16 * 6)
  bytes.fill(0xff, 0, 6)
  for (let index = 0; index < 16; index += 1) {
    const base = 6 + index * 6
    for (let octet = 0; octet < 6; octet += 1) {
      bytes[base + octet] = parseInt(mac.slice(octet * 2, octet * 2 + 2), 16)
    }
  }
  return bytes
}

/** 从本机 IPv4 地址推导 /8、/16、/24 定向广播地址（WOL 穿交换机常用）。 */
export function broadcastAddresses(ip: string): string[] {
  const parts = ip.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return []
  }
  const [a, b, c] = parts as [number, number, number, number]
  return [
    `${a}.255.255.255`,
    `${a}.${b}.255.255`,
    `${a}.${b}.${c}.255`,
  ]
}
