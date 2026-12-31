import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { TunnelStatus } from '@orange-desk/shared'

const execFileAsync = promisify(execFile)

const TUNNEL_NAME = 'orangedesk'
const RELEASES_BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download'
const LOCAL_SIGNALING = 'http://localhost:7480'

interface TunnelPrefs {
  mode: 'quick' | 'named'
  hostname: string
  autoStart: boolean
}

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
 * Remote-access tunnel service.
 *
 * Two modes:
 * - quick: Cloudflare Quick Tunnel (trycloudflare.com). No account, no domain,
 *   no login; the public URL is generated on every start and shown to the user.
 *   This is the default for home users who do not own a domain.
 * - named: a fixed hostname under the user's own Cloudflare account. Browser
 *   login is required only once per machine (cert.pem persists in
 *   ~/.cloudflared); afterwards every start is one click.
 *
 * Preferences (mode / hostname / auto-start) persist in userData so the
 * tunnel can reopen automatically when the app launches.
 */
export class TunnelService {
  private child: ChildProcess | null = null
  private state: TunnelStatus = { phase: 'idle', hostname: '', url: '', binaryReady: false, error: '' }
  private readonly cfDir = join(homedir(), '.cloudflared')
  private readonly prefsPath: string

  constructor(
    private readonly binDir: string,
    private readonly bundledDir: string | undefined,
    private readonly onStateChanged: (status: TunnelStatus) => void,
  ) {
    this.prefsPath = join(dirname(binDir), 'tunnel-prefs.json')
  }

  getPrefs(): TunnelPrefs {
    try {
      const parsed = JSON.parse(readFileSync(this.prefsPath, 'utf-8')) as Partial<TunnelPrefs>
      return {
        mode: parsed.mode === 'named' ? 'named' : 'quick',
        hostname: typeof parsed.hostname === 'string' ? parsed.hostname : '',
        autoStart: parsed.autoStart === true,
      }
    } catch {
      return { mode: 'quick', hostname: '', autoStart: false }
    }
  }

  private savePrefs(patch: Partial<TunnelPrefs>): void {
    try {
      mkdirSync(dirname(this.prefsPath), { recursive: true })
      writeFileSync(this.prefsPath, JSON.stringify({ ...this.getPrefs(), ...patch }), 'utf-8')
    } catch {
      // Preference persistence is best-effort; the tunnel still works.
    }
  }

  getState(): TunnelStatus {
    const prefs = this.getPrefs()
    return {
      ...this.state,
      binaryReady: this.binaryReady(),
      mode: this.state.mode ?? prefs.mode,
      autoStart: prefs.autoStart,
      lastHostname: prefs.hostname,
    }
  }

  setAutoStart(autoStart: boolean): TunnelStatus {
    this.savePrefs({ autoStart })
    return this.getState()
  }

  stop(): void {
    this.child?.kill()
    this.child = null
    this.publish({ ...this.state, phase: 'idle', url: '' })
  }

  /** One click: quick tunnel needs nothing but the binary; named reuses the
   *  one-time browser login stored in ~/.cloudflared/cert.pem. */
  async start(options: { mode?: 'quick' | 'named'; hostname?: string; autoStart?: boolean }): Promise<TunnelStatus> {
    const mode = options.mode ?? this.getPrefs().mode
    if (typeof options.autoStart === 'boolean') this.savePrefs({ autoStart: options.autoStart })
    return mode === 'quick' ? this.startQuick() : this.startNamed(options.hostname ?? '')
  }

  /** Reopen the tunnel on app launch when the user enabled auto-start.
   *  Named mode only restarts when the one-time login already exists, so the
   *  browser never pops up unexpectedly at startup. */
  async autoStartIfNeeded(): Promise<void> {
    const prefs = this.getPrefs()
    if (!prefs.autoStart) return
    if (prefs.mode === 'named' && !existsSync(join(this.cfDir, 'cert.pem'))) return
    await this.start({ mode: prefs.mode, hostname: prefs.hostname })
  }

  private async startQuick(): Promise<TunnelStatus> {
    if (this.state.phase === 'running' && this.state.mode === 'quick') return this.getState()
    this.stop()
    this.savePrefs({ mode: 'quick' })
    try {
      const binary = await this.ensureBinary()
      this.publish({ ...this.state, phase: 'creating', hostname: '', url: '', error: '', mode: 'quick' })
      const url = await this.runQuickTunnel(binary)
      return this.publish({
        phase: 'running',
        hostname: new URL(url).hostname,
        url: `wss://${new URL(url).hostname}`,
        binaryReady: true,
        error: '',
        mode: 'quick',
      })
    } catch (error: unknown) {
      console.error('[tunnel] quick start failed:', error)
      return this.publish({
        ...this.state,
        phase: 'error',
        hostname: '',
        url: '',
        error: error instanceof Error ? error.message : String(error),
        mode: 'quick',
      })
    }
  }

  /** Spawn a Quick Tunnel and resolve with its generated public URL.
   *  Provisioning is rate-limited by Cloudflare (HTTP 429) when many quick
   *  tunnels are created in a short window, so retry with backoff and
   *  surface the last real error line instead of a generic exit message. */
  private async runQuickTunnel(binary: string): Promise<string> {
    let lastError = 'Quick Tunnel exited before producing a URL'
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.spawnQuickTunnel(binary)
      } catch (error: unknown) {
        lastError = error instanceof Error ? error.message : String(error)
        const rateLimited = /429|rate.?limit|too many/i.test(lastError)
        if (!rateLimited || attempt === 2) throw new Error(lastError)
        console.error('[tunnel] quick tunnel rate-limited, retrying in', (attempt + 1) * 10, 's')
        await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 10_000))
      }
    }
    throw new Error(lastError)
  }

  private spawnQuickTunnel(binary: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const child = spawn(binary, ['tunnel', '--url', LOCAL_SIGNALING, '--no-autoupdate'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.child = child
      let buffer = ''
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          child.kill()
          reject(new Error('Quick Tunnel startup timed out; check network access to Cloudflare'))
        }
      }, 45_000)
      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString()
        const match = buffer.match(/(https:\/\/[a-z0-9-]+\.trycloudflare\.com)/i)
        if (match && match[1] && !settled) {
          settled = true
          clearTimeout(timer)
          resolve(match[1])
        }
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('exit', () => {
        if (this.child === child) this.child = null
        if (!settled) {
          settled = true
          clearTimeout(timer)
          const lines = buffer.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
          const key = lines.filter((line) => /fail|error|429|rate.?limit/i.test(line))
          reject(new Error((key.length ? key[key.length - 1] : lines[lines.length - 1]) || 'Quick Tunnel exited before producing a URL'))
        } else {
          this.publish({ ...this.state, phase: 'idle', url: '' })
        }
      })
      child.on('error', (error) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(error)
        }
      })
    })
  }
  private async startNamed(hostname: string): Promise<TunnelStatus> {
    const host = hostname.trim().toLowerCase()
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) {
      return this.publish({ ...this.state, phase: 'error', hostname: host, error: 'Domain format is invalid, e.g. desk.example.com', mode: 'named' })
    }
    if (this.state.phase === 'running' && this.state.hostname === host) return this.getState()
    this.stop()
    try {
      const binary = await this.ensureBinary()
      if (!existsSync(join(this.cfDir, 'cert.pem'))) {
        this.publish({ ...this.state, phase: 'login', hostname: host, error: '', mode: 'named' })
        // Browser login happens once per machine; cert.pem is reused afterwards.
        await execFileAsync(binary, ['tunnel', 'login'])
      }
      this.publish({ ...this.state, phase: 'creating', hostname: host, error: '', mode: 'named' })
      const tunnelId = await this.ensureTunnel(binary)
      this.writeConfig(tunnelId, host)
      try {
        await execFileAsync(binary, ['tunnel', 'route', 'dns', TUNNEL_NAME, host])
      } catch {
        // DNS route already exists: command fails, startup is not blocked.
      }
      this.child = spawn(binary, ['tunnel', 'run', TUNNEL_NAME], { stdio: 'ignore' })
      this.child.on('exit', () => {
        if (this.child) {
          this.child = null
          this.publish({ ...this.state, phase: 'idle', url: '' })
        }
      })
      this.savePrefs({ mode: 'named', hostname: host })
      return this.publish({
        phase: 'running',
        hostname: host,
        url: `wss://${host}`,
        binaryReady: true,
        error: '',
        mode: 'named',
      })
    } catch (error: unknown) {
      console.error('[tunnel] named start failed:', error)
      return this.publish({
        ...this.state,
        phase: 'error',
        hostname: host,
        url: '',
        error: error instanceof Error ? error.message : String(error),
        mode: 'named',
      })
    }
  }

  private bundledBinaryPath(asset: { fileName: string }): string | null {
    if (!this.bundledDir) return null
    if (process.platform === 'darwin') {
      const subdir = join(this.bundledDir, 'darwin-' + (process.arch === 'arm64' ? 'arm64' : 'amd64'))
      const nested = join(subdir, asset.fileName)
      return existsSync(nested) ? nested : join(this.bundledDir, asset.fileName)
    }
    return join(this.bundledDir, asset.fileName)
  }

  private binaryReady(): boolean {
    const asset = binaryAsset()
    if (!asset) return false
    const bundled = this.bundledBinaryPath(asset)
    return Boolean((bundled && existsSync(bundled)) || existsSync(join(this.binDir, asset.fileName)))
  }

  private async ensureBinary(): Promise<string> {
    const asset = binaryAsset()
    if (!asset) throw new Error('One-click tunnel is not supported on ' + process.platform + ' yet')
    // Prefer the binary shipped inside the installer; only download when the
    // app was built without it (dev builds).
    const bundled = this.bundledBinaryPath(asset)
    if (bundled && existsSync(bundled) && (await this.binaryValid(bundled))) return bundled
    const target = join(this.binDir, asset.fileName)
    if (existsSync(target) && (await this.binaryValid(target))) return target
    // A previous interrupted download leaves a truncated file that looks
    // 'ready' but cannot run: drop it before fetching a fresh copy.
    if (existsSync(target)) { try { unlinkSync(target) } catch { /* ignore */ } }
    this.publish({ ...this.state, phase: 'downloading', error: '' })
    mkdirSync(this.binDir, { recursive: true })
    // One automatic re-download: a fresh file can transiently fail to run
    // while the OS security scanner locks it, and a truncated transfer can
    // slip past the HTTP layer. Retry once before surfacing an error.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const downloadTarget = asset.archive ? join(this.binDir, 'cloudflared.tgz') : target
      await this.downloadFile(asset.url, downloadTarget)
      if (asset.archive) {
        await execFileAsync('tar', ['-xzf', downloadTarget, '-C', this.binDir])
        try { unlinkSync(downloadTarget) } catch { /* ignore */ }
      }
      if (existsSync(target) && (await this.binaryValid(target))) return target
      console.error('[tunnel] downloaded cloudflared failed validation, attempt', attempt + 1)
      if (existsSync(target)) { try { unlinkSync(target) } catch { /* ignore */ } }
    }
    throw new Error('cloudflared download finished but the binary does not run; please retry')
  }

  private async binaryValid(path: string): Promise<boolean> {
    // A just-downloaded executable can be momentarily locked by the OS
    // security scanner; retry briefly instead of condemning a good file.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await execFileAsync(path, ['--version'], { timeout: 10_000 })
        return true
      } catch {
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 800))
      }
    }
    return false
  }

  /** Streamed download to a .tmp file, renamed only on success, so an
   *  interrupted transfer never masquerades as a finished binary. Falls back
   *  to curl with retries when fetch stalls. */
  private async downloadFile(url: string, target: string): Promise<void> {
    const tmp = target + '.tmp'
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 90_000)
      const response = await fetch(url, { signal: controller.signal })
      clearTimeout(timer)
      const body = response.body
      if (!response.ok || !body) throw new Error('HTTP ' + response.status)
      const { createWriteStream } = await import('node:fs')
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(tmp)
        const reader = body.getReader()
        const pump = (): void => {
          reader.read().then(({ done, value }) => {
            if (done) { out.end(); resolve(); return }
            out.write(Buffer.from(value))
            pump()
          }).catch(reject)
        }
        out.on('error', reject)
        pump()
      })
    } catch {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      await execFileAsync('curl', ['-L', '--fail', '--retry', '3', '--retry-delay', '2', '-o', tmp, url], {
        timeout: 180_000,
      })
    }
    if (!existsSync(tmp)) throw new Error('cloudflared download produced no file')
    renameSync(tmp, target)
  }
  private async ensureTunnel(binary: string): Promise<string> {
    const uuidPattern = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
    try {
      const { stdout } = await execFileAsync(binary, ['tunnel', 'create', TUNNEL_NAME])
      const match = stdout.match(uuidPattern)
      if (match?.[1]) return match[1]
    } catch {
      // Same-name tunnel already exists: fall back to listing.
    }
    const { stdout } = await execFileAsync(binary, ['tunnel', 'list'])
    const match = stdout.match(uuidPattern)
    if (!match?.[1]) throw new Error('Could not create or read the tunnel; check Cloudflare login')
    return match[1]
  }

  private writeConfig(tunnelId: string, hostname: string): void {
    mkdirSync(this.cfDir, { recursive: true })
    writeFileSync(
      join(this.cfDir, 'config.yml'),
      `tunnel: ${tunnelId}\ncredentials-file: ${join(this.cfDir, `${tunnelId}.json`)}\n\ningress:\n  - hostname: ${hostname}\n    service: ${LOCAL_SIGNALING}\n  - service: http_status:404\n`,
      'utf-8',
    )
  }

  private publish(next: TunnelStatus): TunnelStatus {
    this.state = next
    this.onStateChanged({ ...next })
    return { ...next }
  }
}
