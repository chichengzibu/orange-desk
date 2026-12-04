import dgram from 'node:dgram'
import os from 'node:os'
import { broadcastAddresses, buildMagicPacket, isValidMac } from '@orange-desk/shared'

/** 魔术包目标端口：9（Discard）为标准用法，7（Echo）兼容老网卡。 */
const WOL_PORTS = [9, 7]

/** 本机非内部 IPv4 网卡，WOL 广播地址由它们推导。 */
export function localIPv4Addresses(): string[] {
  const result: string[] = []
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) result.push(info.address)
    }
  }
  return result
}

/** 本机用于 WOL 的代表性 MAC：取第一个已分配 IPv4 的非内部网卡。 */
export function collectWakeMac(): string | null {
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      // 仅看分配了 IPv4 的活跃网卡，虚拟适配器同样可代发广播。
      const normalized = info.mac.replace(/[:-]/g, '').toLowerCase()
      if (info.family === 'IPv4' && !info.internal && isValidMac(normalized)) {
        return normalized
      }
    }
  }
  return null
}

/**
 * 向本机所在局域网发送魔术包：255.255.255.255 全局广播，加上由
 * 本机 IPv4 推导的 /8 /16 /24 定向广播，覆盖大多数家用与办公网络。
 * 源端口用临时端口（绑定 9/7 需要特权且易冲突），目标端口 9 与 7 都发。
 * 返回成功发送的目的地列表；全部失败时列表为空。
 */
export async function sendMagicPackets(mac: string): Promise<string[]> {
  if (!isValidMac(mac)) throw new Error('MAC 地址不合法')
  const packet = buildMagicPacket(mac)
  const targets = ['255.255.255.255']
  for (const ip of localIPv4Addresses()) targets.push(...broadcastAddresses(ip))

  const sent: string[] = []
  const socket = dgram.createSocket('udp4')
  // 未绑定的套接字无法 setBroadcast，先绑定临时端口再发送。
  // Windows 上广播触发的 ICMP 不可达会以 error 事件打到套接字，兜底吞掉。
  socket.on('error', () => {})
  await new Promise<void>((resolve) => {
    socket.once('listening', resolve)
    socket.bind()
  })
  socket.setBroadcast(true)
  try {
    await Promise.all(
      WOL_PORTS.flatMap((port) =>
        targets.map(
          (target) =>
            new Promise<void>((resolve) => {
              socket.send(packet, 0, packet.length, port, target, (error) => {
                if (!error && !sent.includes(target)) sent.push(target)
                resolve()
              })
            }),
        ),
      ),
    )
  } finally {
    socket.close()
  }
  return sent
}
