import { computed, reactive } from 'vue'
import { interpolate, type AppLocaleSetting } from '@orange-desk/shared'
import { zhCN, type MessageKey } from './zh-CN'
import { en } from './en'

/**
 * 渲染层 i18n：语言设置持久化在 localStorage（orangedesk.language），
 * 'auto' 跟随系统；设置通过 locale:set 同步给主进程（托盘/隐私屏文案）。
 */
const LANGUAGE_KEY = 'orangedesk.language'
const dictionaries = { 'zh-CN': zhCN, en } as const

function readSetting(): AppLocaleSetting {
  const raw = localStorage.getItem(LANGUAGE_KEY)
  return raw === 'zh-CN' || raw === 'en' ? raw : 'auto'
}

function systemLocale(): 'zh-CN' | 'en' {
  return (navigator.language ?? 'en').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

const state = reactive<{ setting: AppLocaleSetting }>({ setting: readSetting() })

export const resolvedLocale = computed<'zh-CN' | 'en'>(() =>
  state.setting === 'auto' ? systemLocale() : state.setting,
)

export function languageSetting(): AppLocaleSetting {
  return state.setting
}

export function setLanguageSetting(next: AppLocaleSetting): void {
  state.setting = next
  if (next === 'auto') localStorage.removeItem(LANGUAGE_KEY)
  else localStorage.setItem(LANGUAGE_KEY, next)
  window.orangedesk?.locale?.set(next)
}

/** 启动时把已保存的语言设置同步给主进程（主进程每次冷启动需要从渲染层取回）。 */
export function syncLocaleToMain(): void {
  window.orangedesk?.locale?.set(state.setting)
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  return interpolate(dictionaries[resolvedLocale.value][key], params)
}

export type { MessageKey } from './zh-CN'
