import {
  type SessionInfo,
  type SessionInvitePayload,
  type SessionState,
} from '@orange-desk/shared'

/** 维护会话状态，并保证同一设备同一时间只参与一个会话。 */
export class SessionManager {
  private readonly sessions = new Map<string, SessionInfo>()
  private readonly byDevice = new Map<string, string>()

  /** 创建会话；任一方已在会话中或双方相同时返回 null。 */
  create(invite: SessionInvitePayload): SessionInfo | null {
    if (invite.hostId === invite.controllerId) return null
    // 会话 id 必须唯一，避免复用旧 id 导致无人值守证明被重放或状态被覆盖。
    if (this.sessions.has(invite.sessionId)) return null
    if (this.byDevice.has(invite.hostId) || this.byDevice.has(invite.controllerId)) return null

    const session: SessionInfo = {
      id: invite.sessionId,
      hostId: invite.hostId,
      controllerId: invite.controllerId,
      createdAt: Date.now(),
      state: 'inviting',
    }
    this.sessions.set(session.id, session)
    this.byDevice.set(session.hostId, session.id)
    this.byDevice.set(session.controllerId, session.id)
    return session
  }

  get(sessionId: string): SessionInfo | undefined {
    return this.sessions.get(sessionId)
  }

  getByDevice(deviceId: string): SessionInfo | undefined {
    const sessionId = this.byDevice.get(deviceId)
    return sessionId ? this.sessions.get(sessionId) : undefined
  }

  setState(sessionId: string, state: SessionState): SessionInfo | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    session.state = state
    return session
  }

  end(sessionId: string): SessionInfo | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    this.byDevice.delete(session.hostId)
    this.byDevice.delete(session.controllerId)
    this.sessions.delete(sessionId)
    return session
  }

  isParticipant(sessionId: string, deviceId: string): boolean {
    const session = this.sessions.get(sessionId)
    return session?.hostId === deviceId || session?.controllerId === deviceId
  }

  get size(): number {
    return this.sessions.size
  }
}
