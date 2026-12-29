import net from 'node:net'

/** 管道协议响应：JSON 行，ok=false 时携带 error 说明。 */
interface PipeResponse {
  ok?: boolean
  error?: string
  [key: string]: unknown
}

export interface ServicePing extends PipeResponse {
  ok: true
  service: true
  version: string
  pid: number
  consoleSessionId: number
  consoleUser: string
  consoleState: number
}

const PIPE_PATH = '\\\\.\\pipe\\orangedesk-svc'

/**
 * Windows 系统服务客户端桥：经本机命名管道与服务进程通信
 * （服务程序见 packages/desktop/service/OrangeDeskService.cs）。
 * 服务是可选组件：未安装时所有请求返回 null，上层一律回退本地驱动，
 * 任何管道错误都不抛出、不阻塞应用启动。
 */
export class ServiceBridge {
  /** 探测服务是否在运行；返回 ping 结果或 null。 */
  async probe(timeoutMs = 2_000): Promise<ServicePing | null> {
    const response = await this.request({ cmd: 'ping' }, timeoutMs)
    if (!response || response.ok !== true || response.service !== true) return null
    return response as ServicePing
  }

  /** 请服务代发 SAS（Ctrl+Alt+Del）；服务不可用时返回 null。 */
  async sendSas(): Promise<{ ok: boolean; error?: string } | null> {
    const response = await this.request({ cmd: 'sas' }, 5_000)
    if (!response) return null
    return {
      ok: response.ok === true,
      ...(typeof response.error === 'string' ? { error: response.error } : {}),
    }
  }

  /** 查询交互代理运行状态；服务不可用时返回 null。 */
  async agentStatus(): Promise<{ running: boolean; pid: number } | null> {
    const response = await this.request({ cmd: 'agent-status' }, 2_000)
    if (!response || response.ok !== true) return null
    return {
      running: response.running === true,
      pid: typeof response.pid === 'number' ? response.pid : -1,
    }
  }

  /** 连接管道、发一行 JSON、读一行响应；超时/错误/断连一律 resolve(null)。 */
  private request(payload: Record<string, unknown>, timeoutMs: number): Promise<PipeResponse | null> {
    return new Promise((resolve) => {
      let settled = false
      let buffer = ''
      const socket = net.connect(PIPE_PATH)
      const finish = (value: PipeResponse | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolve(value)
      }
      const timer = setTimeout(() => finish(null), timeoutMs)
      socket.on('connect', () => {
        socket.write(`${JSON.stringify(payload)}\n`)
      })
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        const newline = buffer.indexOf('\n')
        if (newline === -1) return
        try {
          finish(JSON.parse(buffer.slice(0, newline)) as PipeResponse)
        } catch {
          finish(null)
        }
      })
      socket.on('error', () => finish(null))
      socket.on('close', () => finish(null))
    })
  }
}
