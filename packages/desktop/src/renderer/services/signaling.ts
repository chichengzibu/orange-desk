import { DEFAULT_SIGNALING_URL } from '@orange-desk/shared'
import { SignalingClient } from './signaling-client'

export const SIGNALING_URL_KEY = 'orangedesk.signalingUrl'

export function readSignalingUrl(): string {
  return localStorage.getItem(SIGNALING_URL_KEY) ?? DEFAULT_SIGNALING_URL
}

/** 全局唯一的信令客户端，由各 store 订阅同一实例的消息。 */
export const signaling = new SignalingClient(readSignalingUrl())
