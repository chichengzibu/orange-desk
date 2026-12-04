/**
 * 界面语言：跨进程共享的类型、存储键与文案解析。
 * 'auto' 表示跟随系统语言（app.getLocale()）。
 */
export type AppLocaleSetting = 'auto' | 'zh-CN' | 'en'

export const APP_LOCALE_SETTINGS: readonly AppLocaleSetting[] = ['auto', 'zh-CN', 'en']

export function isAppLocaleSetting(value: unknown): value is AppLocaleSetting {
  return typeof value === 'string' && (APP_LOCALE_SETTINGS as readonly string[]).includes(value)
}

/** 本地化文案键（渲染层词典定义键的并集，主进程运行时注入词典）。 */
export type LocaleMessageKey = string

export interface LocalePayload {
  /** 生效语言（auto 已解析）。 */
  resolved: 'zh-CN' | 'en'
  /** 生效语言下的文案表。 */
  messages: Record<string, string>
}

export function interpolate(template: string | undefined, params?: Record<string, string | number>): string {
  if (!template) return ''
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  )
}
