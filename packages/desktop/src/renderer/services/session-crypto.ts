import {
  E2EE_VERSION,
  E2EE_IV_BYTES,
  ECDH_CURVE,
  base64ToBytes,
  bytesToBase64,
  type DataChannelMessage,
  type SealedEnvelope,
} from '@orange-desk/shared'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** 从共享密钥派生 6 位数字短认证串，供双端目视比对防中间人。 */
async function deriveSas(bits: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bits)
  const code = new DataView(digest).getUint32(0, false) % 1_000_000
  return code.toString().padStart(6, '0')
}

function aad(): Uint8Array<ArrayBuffer> {
  return encoder.encode(`orangedesk:e2ee:${E2EE_VERSION}`)
}

/**
 * 会话级端到端加密。私钥永不离开本机，信令服务只转发 SPKI 公钥；
 * 双方用 ECDH 派生相同的 AES-GCM 密钥，中继服务端只能看到密文。
 */
export class SessionCrypto {
  private keyPair: CryptoKeyPair | null = null
  private publicKeyBase64: string | null = null
  private sharedKey: CryptoKey | null = null
  private sas: string | null = null
  private readyResolvers: Array<() => void> = []
  /** 保护 initialize 的并发调用：收到对端公钥时的补偿初始化可能与正常流程同时进入。 */
  private initializePromise: Promise<string> | null = null
  /** 环境不支持 WebCrypto 时禁用加密（如 HTTP 非安全上下文访问网页控制端）。 */
  private disabled = false

  /** 禁用会话加密：之后所有数据走明文兜底，且不再等待密钥协商。 */
  disable(): void {
    this.disabled = true
  }

  get isDisabled(): boolean {
    return this.disabled
  }

  /** 生成本机密钥对，返回可安全公开的公钥（base64 SPKI）。 */
  async initialize(): Promise<string> {
    if (this.disabled) throw new Error('当前环境不支持端到端加密')
    if (this.publicKeyBase64) return this.publicKeyBase64
    if (this.initializePromise) return this.initializePromise

    const pending = (async () => {
      const pair = (await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: ECDH_CURVE },
        true,
        ['deriveKey', 'deriveBits'],
      )) as CryptoKeyPair
      this.keyPair = pair
      const spki = await crypto.subtle.exportKey('spki', pair.publicKey)
      this.publicKeyBase64 = bytesToBase64(new Uint8Array(spki))
      return this.publicKeyBase64
    })()
    this.initializePromise = pending
    try {
      return await pending
    } catch (error) {
      // 生成失败时允许后续重试，而不是永久缓存一个 rejected Promise。
      if (this.initializePromise === pending) this.initializePromise = null
      throw error
    }
  }

  /** 用对端公钥派生共享密钥，返回双端一致的 SAS 校验码。 */
  async acceptRemotePublicKey(value: string): Promise<string> {
    if (!this.keyPair) throw new Error('本机会话密钥尚未初始化')
    let remote: CryptoKey
    try {
      remote = await crypto.subtle.importKey(
        'spki',
        base64ToBytes(value),
        { name: 'ECDH', namedCurve: ECDH_CURVE },
        false,
        [],
      )
    } catch {
      throw new Error('对端会话公钥格式不合法')
    }

    const params = { name: 'ECDH', public: remote } as EcdhKeyDeriveParams
    const bits = new Uint8Array(
      await crypto.subtle.deriveBits(params, this.keyPair.privateKey, 256),
    )
    const sas = await deriveSas(bits)
    const key = await crypto.subtle.deriveKey(
      params,
      this.keyPair.privateKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )

    this.sharedKey = key
    this.sas = sas
    const resolvers = this.readyResolvers
    this.readyResolvers = []
    resolvers.forEach((resolve) => resolve())
    return sas
  }

  get isReady(): boolean {
    return this.sharedKey !== null
  }

  /** 6 位 SAS 校验码；未就绪时返回 null。 */
  get shortCode(): string | null {
    return this.sas
  }

  /** 等待密钥协商完成；超时返回 false，由调用方决定是否降级。 */
  waitReady(timeout: number): Promise<boolean> {
    // 禁用模式不存在协商成功的可能：立即返回，避免上层每条消息白等满超时。
    if (this.disabled) return Promise.resolve(false)
    if (this.sharedKey) return Promise.resolve(true)
    return new Promise((resolve) => {
      let timer = 0
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        resolve(ok)
      }
      timer = window.setTimeout(() => finish(false), timeout)
      this.readyResolvers.push(() => finish(true))
    })
  }

  /** 加密一条业务消息。 */
  async seal(message: DataChannelMessage): Promise<SealedEnvelope> {
    if (!this.sharedKey) throw new Error('会话密钥尚未就绪')
    const iv = crypto.getRandomValues(new Uint8Array(E2EE_IV_BYTES))
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad() },
      this.sharedKey,
      encoder.encode(JSON.stringify(message)),
    )
    return {
      kind: 'sealed',
      v: E2EE_VERSION,
      iv: bytesToBase64(iv),
      data: bytesToBase64(new Uint8Array(ciphertext)),
    }
  }

  /** 解密一条加密信封；密文被篡改或版本不匹配时返回 null。 */
  async open(envelope: SealedEnvelope): Promise<DataChannelMessage | null> {
    if (!this.sharedKey || envelope.v !== E2EE_VERSION) return null
    try {
      const plaintext = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: base64ToBytes(envelope.iv),
          additionalData: aad(),
        },
        this.sharedKey,
        base64ToBytes(envelope.data),
      )
      const message = JSON.parse(decoder.decode(plaintext)) as DataChannelMessage
      if (!message || typeof message.kind !== 'string' || message.kind === 'sealed') return null
      return message
    } catch {
      return null
    }
  }

  reset(): void {
    this.keyPair = null
    this.publicKeyBase64 = null
    this.initializePromise = null
    this.sharedKey = null
    this.sas = null
    const resolvers = this.readyResolvers
    this.readyResolvers = []
    resolvers.forEach((resolve) => resolve())
  }
}
