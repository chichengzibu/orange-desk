import { app } from 'electron'
import { isAppLocaleSetting, type AppLocaleSetting } from '@orange-desk/shared'
import { MAIN_MESSAGES } from './i18n.js'

/**
 * 主进程生效语言：渲染层通过 locale:set 同步用户设置（'auto' 跟随系统）。
 * 主进程按解析结果重建托盘菜单、隐私屏遮挡页等自身文案。
 */
let setting: AppLocaleSetting = 'auto'
let listeners: Array<(resolved: 'zh-CN' | 'en') => void> = []

export function setLocaleSetting(value: unknown): void {
  if (!isAppLocaleSetting(value) || value === setting) return
  setting = value
  const resolved = resolvedLocale()
  for (const listener of listeners) listener(resolved)
}

export function resolvedLocale(): 'zh-CN' | 'en' {
  if (setting !== 'auto') return setting
  return app.getLocale().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

export function msg(key: string): string {
  return MAIN_MESSAGES[resolvedLocale()][key as keyof (typeof MAIN_MESSAGES)['zh-CN']] ?? key
}

/** 语言切换监听（托盘菜单等需要按新语言重建的组件使用）。 */
export function onLocaleChanged(listener: (resolved: 'zh-CN' | 'en') => void): void {
  listeners.push(listener)
}
