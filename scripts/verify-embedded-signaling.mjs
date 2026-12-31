// 验证安装版内嵌信令：信令子包导出可启动、局域网发现广播互通、
// 主机选举确定性、内嵌服务单实例当主机、端口占用时回退已有服务。
import { readFileSync } from 'node:fs'
import { SignalingServer } from '../packages/signaling/dist/server.js'
import {
  LanDiscovery,
  decodeAnnouncement,
  electHost,
  encodeAnnouncement,
  pickLanAddress,
} from '../packages/desktop/src/main/services/lan-discovery.ts'
import { EmbeddedSignaling } from '../packages/desktop/src/main/services/embedded-signaling.ts'

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 1. 发现广播编解码：正常往返、错误标识拒绝。
{
  const announcement = { deviceId: 'dev-1', host: '192.168.1.10', port: 7480, ts: 123 }
  const decoded = decodeAnnouncement(encodeAnnouncement(announcement))
  record('发现广播编解码往返', JSON.stringify(decoded) === JSON.stringify(announcement))
  record('错误标识广播被拒绝', decodeAnnouncement(Buffer.from('{"magic":"other"}')) === null)
  record('畸形广播被拒绝', decodeAnnouncement(Buffer.from('not-json')) === null)
}

// 2. 主机选举：字典序最小者当选，过期对端不参与。
{
  const now = Date.now()
  const peers = new Map([
    ['dev-b', { deviceId: 'dev-b', host: '192.168.1.2', port: 7480, lastSeenAt: now }],
    ['dev-a', { deviceId: 'dev-a', host: '192.168.1.3', port: 7480, lastSeenAt: now }],
  ])
  record('选举选出字典序最小设备', electHost('dev-c', peers, now) === 'dev-a')
  record('无对端时本机当主机', electHost('dev-c', new Map(), now) === 'dev-c')
  const stale = new Map([
    ['dev-a', { deviceId: 'dev-a', host: '192.168.1.3', port: 7480, lastSeenAt: now - 60_000 }],
  ])
  record('过期对端不参与选举', electHost('dev-c', stale, now) === 'dev-c')
}

// 3. 局域网地址选取：跳过回环/链路本地，私有网段优先。
{
  const address = pickLanAddress({
    loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    apipa: [{ address: '169.254.1.2', family: 'IPv4', internal: false }],
    wifi: [{ address: '192.168.1.5', family: 'IPv4', internal: false }],
    public: [{ address: '8.8.8.8', family: 'IPv4', internal: false }],
  })
  record('局域网地址优先私有网段', address === '192.168.1.5')
  // 热点虚拟网卡（192.168.137.1）与 WSL/Docker 网卡必须让位于真实局域网网卡。
  const hotspotFirst = pickLanAddress({
    'Local Area Connection* 1': [{ address: '192.168.137.1', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.19.0.1', family: 'IPv4', internal: false }],
    'Wi-Fi': [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
  })
  record('虚拟网卡不被选为宣告地址', hotspotFirst === '192.168.1.20')
  const onlyVirtual = pickLanAddress({
    'Local Area Connection* 1': [{ address: '192.168.137.1', family: 'IPv4', internal: false }],
  })
  record('仅有虚拟网卡时兜底返回', onlyVirtual === '192.168.137.1')
}

// 4. 信令子包导出可直接启动并通过健康检查。
{
  const server = new SignalingServer({
    host: '127.0.0.1',
    port: 17480,
    helloTimeout: 5_000,
    heartbeatInterval: 60_000,
    deviceTimeout: 120_000,
    maxConnections: 10,
  })
  await server.start()
  const health = await fetch('http://127.0.0.1:17480/healthz').then((res) => res.json())
  await server.stop()
  record('信令子包服务健康检查', health.status === 'ok')
}

// 5. 两个发现实例经 UDP 回环互相看见（测试用单播目标代替广播）。
// Windows 上同一 UDP 端口无法双绑，故测试时监听/宣告端口交叉分离；
// 生产环境两者均为 7481，跨机器不受此限制。
{
  const make = (deviceId, discoveryPort, announcePort) =>
    new LanDiscovery({
      deviceId,
      port: 7480,
      discoveryPort,
      announcePort,
      broadcastAddress: '127.0.0.1',
      announceIntervalMs: 100,
      getLanAddress: () => '127.0.0.1',
    })
  const a = make('dev-a', 17481, 17482)
  const b = make('dev-b', 17482, 17481)
  await a.start()
  await b.start()
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && !(a.getPeers().has('dev-b') && b.getPeers().has('dev-a'))) {
    await sleep(100)
  }
  record('发现实例互相看见', a.getPeers().has('dev-b') && b.getPeers().has('dev-a'))
  // 持续广播时 firstSeenAt 保持首次时刻（选举防抖依据），lastSeenAt 持续刷新。
  const firstSeen = a.getPeers().get('dev-b')?.firstSeenAt
  await sleep(350)
  const after = a.getPeers().get('dev-b')
  record(
    '对端 firstSeenAt 不被重复广播重置',
    typeof firstSeen === 'number' && after?.firstSeenAt === firstSeen && (after?.lastSeenAt ?? 0) >= firstSeen,
  )
  a.stop()
  b.stop()
}

// 6. 内嵌信令单实例当主机并提供健康检查；同端口第二实例回退已有服务。
{
  const first = new EmbeddedSignaling({ deviceId: 'dev-a', port: 17482, discoveryPort: 17483 })
  await first.start()
  const firstStatus = first.getStatus()
  const health = await fetch('http://127.0.0.1:17482/healthz').then((res) => res.json()).catch(() => null)
  record(
    '内嵌信令单实例当主机',
    firstStatus.role === 'host' && firstStatus.url === 'ws://127.0.0.1:17482' && health?.status === 'ok',
  )

  const second = new EmbeddedSignaling({ deviceId: 'dev-b', port: 17482, discoveryPort: 17484 })
  await second.start()
  const secondStatus = second.getStatus()
  record(
    '端口占用时回退已有服务',
    secondStatus.url === 'ws://127.0.0.1:17482' && secondStatus.role === 'external',
  )
  await second.dispose()
  await first.dispose()
}

// 7. 异地连接指引完整性：隧道一键脚本与设置页提示存在且内容指向 wss 手动模式。
{
  const tunnelScript = readFileSync('scripts/windows/start-tunnel.ps1', 'utf8')
  record(
    '异地隧道脚本就绪',
    tunnelScript.includes('cloudflared') &&
      tunnelScript.includes('cloudflare/cloudflared/releases') &&
      tunnelScript.includes('http://localhost:$LocalPort') &&
      tunnelScript.includes('wss://'),
  )
  const fetchScript = readFileSync('scripts/fetch-cloudflared.mjs', 'utf8')
  const builderYml = readFileSync('packages/desktop/electron-builder.yml', 'utf8')
  record(
    '内置 cloudflared 打包就绪',
    fetchScript.includes('resources/cloudflared') &&
      fetchScript.includes('cloudflared') &&
      builderYml.includes('resources/cloudflared') &&
      builderYml.includes('to: cloudflared'),
  )
  const settingsView = readFileSync('packages/desktop/src/renderer/views/SettingsView.vue', 'utf8')
  record('设置页含异地连接提示', settingsView.includes('settings.signalingRemoteHint'))
}

// 8. 内嵌信令托管网页端：浏览器打开 http://主机:7480/ 应返回网页控制端首页。
{
  const embedded = new EmbeddedSignaling({
    deviceId: 'dev-web',
    port: 17492,
    discoveryPort: 17493,
    webDir: 'packages/web/dist',
  })
  await embedded.start()
  const home = await fetch('http://127.0.0.1:17492/').then(async (res) => ({
    status: res.status,
    body: await res.text(),
  }))
  const appJs = await fetch('http://127.0.0.1:17492/app.js').then((res) => res.status)
  await embedded.dispose()
  record(
    '内嵌信令托管网页端首页与脚本',
    home.status === 200 && home.body.includes('app.js') && appJs === 200,
  )
}

const failed = results.filter((item) => !item.passed)
console.log(failed.length ? `\n${failed.length} 项失败` : `\n全部 ${results.length} 项通过`)
process.exit(failed.length ? 1 : 0)
