/** chrome.storage.local 的类型化封装 */
import { emptyTemplate, normalizeTemplate, type ResumeTemplate } from './template/index.ts'

export type LlmChain = 'builtin' | 'custom'

export interface CustomLlmSettings {
  baseUrl: string
  apiKey: string
  model: string
  fastModel: string
}

export interface LlmSettings {
  /** 当前使用的链路 */
  chain: LlmChain
  custom: CustomLlmSettings
}

export interface UiPrefs {
  lastTab: 'resume' | 'template' | 'fill'
}

export const STORAGE_KEYS = {
  llmSettings: 'llmSettings',
  uiPrefs: 'uiPrefs',
  /** 内置固定简历模板 JSON */
  resumeTemplate: 'resumeTemplate',
  /** 字段纠错记忆：{ [domain]: { [label]: schemaPath } }（M3 起） */
  mappingMemory: 'mappingMemory',
} as const

export const DEFAULT_LLM_SETTINGS: LlmSettings = {
  chain: 'builtin',
  custom: { baseUrl: '', apiKey: '', model: '', fastModel: '' },
}

export const DEFAULT_UI_PREFS: UiPrefs = { lastTab: 'resume' }

type KeyMap = {
  [STORAGE_KEYS.llmSettings]: LlmSettings
  [STORAGE_KEYS.uiPrefs]: UiPrefs
  [STORAGE_KEYS.resumeTemplate]: ResumeTemplate
  [STORAGE_KEYS.mappingMemory]: Record<string, Record<string, string>>
}

export async function getValue<K extends keyof KeyMap>(
  key: K,
  fallback: KeyMap[K],
): Promise<KeyMap[K]> {
  const raw = await chrome.storage.local.get(key)
  const value = raw[key as string]
  return (value === undefined || value === null ? fallback : value) as KeyMap[K]
}

export async function setValue<K extends keyof KeyMap>(key: K, value: KeyMap[K]): Promise<void> {
  await chrome.storage.local.set({ [key]: value })
}

export async function removeValue(key: keyof KeyMap): Promise<void> {
  await chrome.storage.local.remove(key as string)
}

export function getLlmSettings(): Promise<LlmSettings> {
  return getValue(STORAGE_KEYS.llmSettings, DEFAULT_LLM_SETTINGS)
}

export function setLlmSettings(settings: LlmSettings): Promise<void> {
  return setValue(STORAGE_KEYS.llmSettings, settings)
}

export function getUiPrefs(): Promise<UiPrefs> {
  return getValue(STORAGE_KEYS.uiPrefs, DEFAULT_UI_PREFS)
}

export function setUiPrefs(prefs: UiPrefs): Promise<void> {
  return setValue(STORAGE_KEYS.uiPrefs, prefs)
}

/** 读取模板；不存在或结构不可信时返回空模板（已按当前内置版本规范化） */
export async function getResumeTemplate(): Promise<ResumeTemplate> {
  const raw = await getValue(STORAGE_KEYS.resumeTemplate, emptyTemplate())
  return normalizeTemplate(raw)
}

export async function setResumeTemplate(template: ResumeTemplate): Promise<void> {
  const normalized = normalizeTemplate(template)
  normalized.updated_at = new Date().toISOString()
  await setValue(STORAGE_KEYS.resumeTemplate, normalized)
}

export function clearResumeTemplate(): Promise<void> {
  return removeValue(STORAGE_KEYS.resumeTemplate)
}

/** 字段纠错记忆：{ [域名]: { [页面标签]: 模板路径 } } */
export function getMappingMemory(): Promise<Record<string, Record<string, string>>> {
  return getValue(STORAGE_KEYS.mappingMemory, {})
}

export function setMappingMemory(memory: Record<string, Record<string, string>>): Promise<void> {
  return setValue(STORAGE_KEYS.mappingMemory, memory)
}

export function clearMappingMemory(): Promise<void> {
  return removeValue(STORAGE_KEYS.mappingMemory)
}

/** 首次安装时写入默认值（不覆盖已有配置） */
export async function ensureDefaults(): Promise<void> {
  const raw = await chrome.storage.local.get([STORAGE_KEYS.llmSettings, STORAGE_KEYS.uiPrefs])
  const patch: Record<string, unknown> = {}
  if (!raw[STORAGE_KEYS.llmSettings]) patch[STORAGE_KEYS.llmSettings] = DEFAULT_LLM_SETTINGS
  if (!raw[STORAGE_KEYS.uiPrefs]) patch[STORAGE_KEYS.uiPrefs] = DEFAULT_UI_PREFS
  if (Object.keys(patch).length > 0) {
    await chrome.storage.local.set(patch)
  }
}

export function onStorageChanged(
  handler: (changes: { [key: string]: chrome.storage.StorageChange }) => void,
): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') handler(changes)
  })
}
