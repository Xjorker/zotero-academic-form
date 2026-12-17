/**
 * 内置固定简历模板的对外入口：空模板、规范化/迁移、工具函数。
 */
import { OPEN_ANSWER_FIELDS, SECTIONS, type SectionKey } from './fields.ts'
import {
  TEMPLATE_VERSION,
  type OpenAnswer,
  type Profile,
  type ResumeTemplate,
  type Skills,
} from './types.ts'

export * from './types.ts'
export * from './fields.ts'
export * from './paths.ts'

function emptyOpenAnswer(): OpenAnswer {
  return { value: '', status: 'empty', basis: [] }
}

/** 某个数组区块的空条目（用户点「添加一段」时使用） */
export function createEmptyItem(sectionKey: SectionKey): Record<string, string> {
  const section = SECTIONS.find((s) => s.key === sectionKey)
  const item: Record<string, string> = {}
  for (const field of section?.fields ?? []) item[field.key] = ''
  return item
}

export function emptyTemplate(): ResumeTemplate {
  const t = {
    template_version: TEMPLATE_VERSION,
    updated_at: new Date().toISOString(),
    profile: createEmptyItem('profile'),
    skills: createEmptyItem('skills'),
    open_answers: {} as ResumeTemplate['open_answers'],
    custom_fields: [],
    meta: {},
  } as unknown as ResumeTemplate

  // 数组区块一律从 SECTIONS 派生，新增区块不必再手工补一行
  for (const section of SECTIONS) {
    if (section.shape !== 'array') continue
    ;(t as unknown as Record<string, unknown>)[section.key] = []
  }

  for (const { key } of OPEN_ANSWER_FIELDS) {
    t.open_answers[key] = emptyOpenAnswer()
  }
  return t
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function asString(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return ''
}

function normalizeObjectSection(sectionKey: SectionKey, raw: unknown): Record<string, string> {
  const base = createEmptyItem(sectionKey)
  if (!isRecord(raw)) return base
  for (const key of Object.keys(base)) base[key] = asString(raw[key])
  return base
}

function normalizeArraySection(sectionKey: SectionKey, raw: unknown): Array<Record<string, string>> {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .map((item) => normalizeObjectSection(sectionKey, item))
}

function normalizeOpenAnswer(raw: unknown): OpenAnswer {
  if (!isRecord(raw)) return emptyOpenAnswer()
  const status = raw.status
  return {
    value: asString(raw.value),
    status: status === 'draft' || status === 'approved' ? status : 'empty',
    basis: Array.isArray(raw.basis) ? raw.basis.map(asString).filter((s) => s.trim()) : [],
  }
}

/**
 * 把任意输入（storage 里的旧数据、导入的 JSON、LLM 抽取结果）规范化为当前版本的模板。
 * 缺失字段补空、类型不符清空，绝不抛错——上层据此判断「结构是否可信」。
 */
export function normalizeTemplate(raw: unknown): ResumeTemplate {
  const t = emptyTemplate()
  if (!isRecord(raw)) return t

  t.profile = normalizeObjectSection('profile', raw.profile) as unknown as Profile
  t.skills = normalizeObjectSection('skills', raw.skills) as unknown as Skills
  for (const section of SECTIONS) {
    if (section.shape !== 'array') continue
    ;(t as unknown as Record<string, unknown>)[section.key] = normalizeArraySection(
      section.key,
      (raw as Record<string, unknown>)[section.key],
    )
  }

  const openRaw = isRecord(raw.open_answers) ? raw.open_answers : {}
  for (const { key } of OPEN_ANSWER_FIELDS) {
    t.open_answers[key] = normalizeOpenAnswer(openRaw[key])
  }

  if (Array.isArray(raw.custom_fields)) {
    t.custom_fields = raw.custom_fields
      .filter(isRecord)
      .map((item) => ({ label: asString(item.label), value: asString(item.value) }))
  }

  if (isRecord(raw.meta)) {
    for (const [path, meta] of Object.entries(raw.meta)) {
      if (!isRecord(meta)) continue
      const source = meta.source === 'user' ? 'user' : 'parsed'
      t.meta[path] = {
        source,
        evidence: meta.evidence === undefined ? undefined : asString(meta.evidence),
        confidence: meta.confidence === 'low' ? 'low' : 'high',
        updatedAt: meta.updatedAt === undefined ? undefined : asString(meta.updatedAt),
      }
    }
  }

  const version = Number(raw.template_version)
  t.template_version = Number.isFinite(version) ? version : TEMPLATE_VERSION
  t.updated_at = asString(raw.updated_at) || t.updated_at
  return t
}

export function cloneTemplate(t: ResumeTemplate): ResumeTemplate {
  return JSON.parse(JSON.stringify(t)) as ResumeTemplate
}

/** 模板是否已有任何实质内容（用于判断「是否解析过」） */
export function hasContent(t: ResumeTemplate): boolean {
  for (const section of SECTIONS) {
    const container: unknown = (t as unknown as Record<string, unknown>)[section.key]
    if (Array.isArray(container)) {
      if (container.some((item) => Object.values(item as Record<string, string>).some((v) => v.trim()))) {
        return true
      }
    } else if (isRecord(container)) {
      if (Object.values(container).some((v) => typeof v === 'string' && v.trim())) return true
    }
  }
  return Object.values(t.open_answers).some((a) => a.value.trim())
}

/** 结构版本是否与当前内置模板一致（不一致时提示用户重新校对） */
export function isCurrentVersion(t: ResumeTemplate): boolean {
  return t.template_version === TEMPLATE_VERSION
}
