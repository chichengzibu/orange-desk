import { loadConfig } from './config.js'
import { SignalingServer } from './transport/websocket-server.js'

const server = new SignalingServer(loadConfig())

await server.start()

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[orangedesk] 收到 ${signal}，正在关闭信令服务…`)
  await server.stop()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
