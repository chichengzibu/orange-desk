/**
 * 审计事件类型：覆盖安全关键动作。
 * 会话建立/结束由两端各自记录（本机视角）；无人值守校验、文件落盘、
 * 远程开机代发与设备移除由主进程在决策点直接记录。
 */
export type AuditEventKind =
  | 'session-start'
  | 'session-end'
  | 'access-verify'
  | 'file-received'
  | 'file-sent'
  | 'wol-sent'
  | 'trusted-removed'
  /** 被控端执行了控制端发来的远程电源指令（锁定/关机/重启），由主进程记录。 */
  | 'remote-power'

/** 渲染层允许经 IPC 上报的事件类型；其余类型只允许主进程内部记录。 */
export const RENDERER_AUDIT_KINDS: readonly AuditEventKind[] = [
  'session-start',
  'session-end',
  'file-sent',
]

/** 单条审计事件；以 JSON Lines 追加写入 userData/audit.jsonl。 */
export interface AuditEvent {
  /** 事件发生时间（毫秒时间戳）。 */
  ts: number
  kind: AuditEventKind
  /** 事件主体：对端设备、文件名、MAC 或设备标识等。 */
  subject: string
  /** 补充说明：裁决结果、落盘路径、失败原因等。 */
  detail?: string
}
