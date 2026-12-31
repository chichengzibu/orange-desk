import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { TunnelPhase, TunnelStatus } from '@orange-desk/shared'

const execFileAsync = promisify(execFile)

const TUNNEL_NAME = 'orangedesk'
const RELEASES_BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download'

/** 各平台官方二进制下载信息；darwin 为 tgz 压缩包，其余为裸二进制。 */
function binaryAsset(): { fileName: string; url: string; archive: boolean } | null {
  if (process.platform === 'win32') {
    return { fileName: 'cloudflared.exe', url: `${RELEASES_BASE}/cloudflared-windows-amd64.exe`, archive: false }
  }
  if (process.platform === 'linux') {
    return { fileName: 'cloudflared', url: `${RELEASES_BASE}/cloudflared-linux-amd64`, archive: false }
  }
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    return {
      fileName: 'cloudflared',
      url: `${RELEASES_BASE}/cloudflared-darwin-${arch}.tgz`,
      archive: true,
    }
  }
  return null
}

/**
 * 异地连接一键服务：首次使用时自动下载 cloudflared、打开浏览器登录
 * Cloudflare、创建隧道并把本机信令暴露为 wss 域名；无需用户手动安装任何工具。
 */
export class TunnelService {
  private child: ChildProcess | null = null
  private state: TunnelStatus = { phase: 'idle', hostname: '', url: '', binaryReady: false, error: '' }
  private readonly cfDir = join(homedir(), '.cloudflared')

  constructor(
    private readonly binDir: string,
    private readonly onStateChanged: (status: TunnelStatus) => void,
  ) {}

  getState(): TunnelStatus {
    return { ...this.state, binaryReady: this.binaryReady() }
  }

  stop(): void {
    this.child?.kill()
    this.child = null
    this.publish({ ...this.state, phase: 'idle', url: '' })
  }

  /** 一键开启：下载 -> 登录 -> 建隧道 -> 写配置 -> 路由 DNS -> 启动。 */
  async start(hostname: string): Promise<TunnelStatus> {
    const host = hostname.trim().toLowerCase()
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) {
      return this.publish({ ...this.state, phase: 'error', hostname: host, error: '域名格式不正确，请填写如 desk.example.com' })
    }
    if (this.state.phase === 'running' && this.state.hostname === host) return this.getState()
    this.stop()
    try {
      const binary = await this.ensureBinary()
      if (!existsSync(join(this.cfDir, 'cert.pem'))) {
        this.publish({ ...this.state, phase: 'login', hostname: host, error: '' })
        // 打开浏览器完成 Cloudflare 登录，等待用户确认后返回。
        await execFileAsync(binary, ['tunnel', 'login'])
      }
      this.publish({ ...this.state, phase: 'creating', hostname: host, error: '' })
      const tunnelId = await this.ensureTunnel(binary)
      this.writeConfig(tunnelId, host)
      try {
        await execFileAsync(binary, ['tunnel', 'route', 'dns', TUNNEL_NAME, host])
      } catch {
        // DNS 路由已存在时命令会失败，不阻断启动。
      }
      this.child = spawn(binary, ['tunnel', 'run', TUNNEL_NAME], { stdio: 'ignore' })
      this.child.on('exit', () => {
        if (this.child) {
          this.child = null
          this.publish({ ...this.state, phase: 'idle', url: '' })
        }
      })
      return this.publish({
        phase: 'running',
        hostname: host,
        url: `wss://${host}`,
        binaryReady: true,
        error: '',
      })
    } catch (error: unknown) {
      return this.publish({
        ...this.state,
        phase: 'error',
        hostname: host,
        url: '',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private binaryReady(): boolean {
    const asset = binaryAsset()
    return Boolean(asset && existsSync(join(this.binDir, asset.fileName)))
  }

  private async ensureBinary(): Promise<string> {
    const asset = binaryAsset()
    if (!asset) throw new Error(`当前平台 ${process.platform} 暂不支持一键隧道，请用 scripts\\windows\\start-tunnel.ps1`)
    const target = join(this.binDir, asset.fileName)
    if (existsSync(target)) return target
    this.publish({ ...this.state, phase: 'downloading', error: '' })
    mkdirSync(this.binDir, { recursive: true })
    const response = await fetch(asset.url)
    if (!response.ok) throw new Error(`下载 cloudflared 失败（HTTP ${response.status}）`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (asset.archive) {
      const archivePath = join(this.binDir, 'cloudflared.tgz')
      writeFileSync(archivePath, buffer)
      await execFileAsync('tar', ['-xzf', archivePath, '-C', this.binDir])
    } else {
      writeFileSync(target, buffer)
    }
    if (!existsSync(target)) throw new Error('cloudflared 解压后未找到可执行文件')
    return target
  }

  private async ensureTunnel(binary: string): Promise<string> {
    const uuidPattern = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
    try {
      const { stdout } = await execFileAsync(binary, ['tunnel', 'create', TUNNEL_NAME])
      const match = stdout.match(uuidPattern)
      if (match?.[1]) return match[1]
    } catch {
      // 同名隧道已存在时 create 失败，改从列表读取。
    }
    const { stdout } = await execFileAsync(binary, ['tunnel', 'list'])
    const match = stdout.match(uuidPattern)
    if (!match?.[1]) throw new Error('无法创建或读取隧道，请检查 Cloudflare 登录状态')
    return match[1]
  }

  private writeConfig(tunnelId: string, hostname: string): void {
    mkdirSync(this.cfDir, { recursive: true })
    writeFileSync(
      join(this.cfDir, 'config.yml'),
      `tunnel: ${tunnelId}\ncredentials-file: ${join(this.cfDir, `${tunnelId}.json`)}\n\ningress:\n  - hostname: ${hostname}\n    service: http://localhost:7480\n  - service: http_status:404\n`,
      'utf-8',
    )
  }

  private publish(next: TunnelStatus): TunnelStatus {
    this.state = next
    this.onStateChanged({ ...next })
    return { ...next }
  }
}
