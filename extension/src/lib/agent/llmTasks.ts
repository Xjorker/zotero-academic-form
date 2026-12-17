/**
 * LLM 任务封装：简历解析、字段对齐兜底、开放性问答起草、填充失败修复。
 *
 * 统一走 LlmProvider（双链路），全部要求 JSON 输出；
 * 所有 prompt 都遵守同一条红线：**不编造**——简历里没有的信息一律留空。
 */
import { complete } from '../llm/provider.ts'
import { LlmError } from '../llm/types.ts'
import { SECTIONS, OPEN_ANSWER_FIELDS } from '../template/fields.ts'
import {
  emptyTemplate,
  listLeafEntries,
  normalizeTemplate,
  type ResumeTemplate,
} from '../template/index.ts'
import type { FormField } from './types.ts'
import { candidatePatterns } from './align.ts'

/* ------------------------------------------------------------------ */
/* 1. 简历 → 内置模板                                                  */
/* ------------------------------------------------------------------ */

/** 生成给模型看的模板骨架（字段名 + 中文名注释） */
export function templateSkeleton(): string {
  const lines: string[] = ['{']
  for (const section of SECTIONS) {
    const fields = section.fields.map((f) => `    "${f.key}": ""`).join(',\n')
    if (section.shape === 'array') {
      lines.push(`  "${section.key}": [  // ${section.label}（多段，按时间倒序）`)
      lines.push('  {')
      lines.push(fields)
      lines.push('  }')
      lines.push('  ],')
    } else {
      lines.push(`  "${section.key}": {  // ${section.label}`)
      lines.push(fields)
      lines.push('  },')
    }
  }
  lines.push('  "evidence": { "字段路径": "简历原文片段" },')
  lines.push('  "low_confidence": ["字段路径"]')
  lines.push('}')
  return lines.join('\n')
}

export function fieldDictionary(): string {
  const out: string[] = []
  for (const section of SECTIONS) {
    const prefix = section.shape === 'array' ? `${section.key}[i]` : section.key
    const fields = section.fields.map((f) => `${f.key}=${f.label}`).join('；')
    out.push(`- ${section.label}（${prefix}）：${fields}`)
  }
  return out.join('\n')
}

export interface ParseResumeResult {
  template: ResumeTemplate
  /** LLM 认为拿不准的字段路径 */
  lowConfidence: string[]
  notes: string[]
  model: string
  elapsedMs: number
}

export const PARSE_SYSTEM = `你是一名严格的简历解析器。任务：把用户简历原文解析成固定 JSON 结构。

规则（必须遵守）：
1. 只提取原文中**明确出现**的信息；找不到就填空字符串 ""，绝对不要推测、不要补全、不要编造。
2. 不要把同一段经历拆成多条，也不要把一条拆成多条；多段经历按结束时间倒序排列（未结束写「至今」）。
3. 日期统一写成 YYYY-MM（如 2027-06），只有年份就写 YYYY。
4. 「学历」写本科/硕士研究生/博士研究生；「学位」写学士/硕士/博士。
5. 论文的「本人位次」写「第一作者」「第二作者」这类原文能推出的说法，推不出就留空。
6. evidence 里为每个非空字段给出简历原文片段（不超过 60 字），用于人工核对。
7. low_confidence 列出你拿不准的字段路径（如时间线、位次、学历学位）。
8. 证书与语言能力：简历里**逐条列出**（如「英语 CET-6 580」「日语 N2」）就填 certificates / languages 数组；只有一句笼统概述（如「英语良好」）才填 skills.certificates / skills.language_ability，两者不要同时填。
9. 「在校经历」指社团、学生工作、志愿活动等在校期间的实践，不要和实习经历、项目经历混淆；实习/正式工作统一填 internships，type 写「实习」或「全职」。
10. 只输出 JSON，不要解释。`

export async function parseResumeToTemplate(resumeText: string): Promise<ParseResumeResult> {
  const trimmed = resumeText.trim()
  if (trimmed.length < 50) throw new Error('简历文本过短，无法解析')

  const user = `【输出结构】
${templateSkeleton()}

【字段字典】
${fieldDictionary()}

【简历原文】
${trimmed.slice(0, 24_000)}`

  const call = () =>
    complete({
      system: PARSE_SYSTEM,
      user,
      json: true,
      // 实测 pro 解析一份 2000 字简历要 130~265 秒且可能截断，flash 质量相当且快得多
      tier: 'fast',
      temperature: 0.1,
      timeoutMs: 240_000,
    })

  let result: Awaited<ReturnType<typeof call>>
  try {
    result = await call()
  } catch (err) {
    // JSON 解析失败时做一次「修复重试」
    if (isBadJsonError(err) && err.rawContent) {
      const fixed = await repairJson(err.rawContent, templateSkeleton())
      result = { content: JSON.stringify(fixed), data: fixed, model: 'repair', elapsedMs: 0 }
    } else {
      throw err
    }
  }

  let raw = (result.data ?? {}) as Record<string, unknown>
  // 模型偶尔会把结果包一层（{"resume": {...}} / {"data": {...}}），这里剥掉
  const knownKeys = new Set([...SECTIONS.map((s) => s.key), 'evidence', 'low_confidence'])
  if (!Object.keys(raw).some((k) => knownKeys.has(k))) {
    const inner = Object.values(raw).find((v) => typeof v === 'object' && v !== null && !Array.isArray(v))
    if (inner) raw = inner as Record<string, unknown>
  }
  console.info('[resume-filler] 解析返回字段：', Object.keys(raw).join(','))
  const template = normalizeTemplate(raw)
  const notes: string[] = []

  // 落地 evidence / confidence 元信息
  const evidence = (raw.evidence ?? {}) as Record<string, unknown>
  const low = new Set(
    Array.isArray(raw.low_confidence) ? raw.low_confidence.map((x) => String(x)) : [],
  )
  const now = new Date().toISOString()
  template.meta = {}
  for (const entry of listLeafEntries(template)) {
    const snippet = typeof evidence[entry.path] === 'string' ? (evidence[entry.path] as string) : undefined
    template.meta[entry.path] = {
      source: 'parsed',
      evidence: snippet,
      confidence: low.has(entry.path) || low.has(entry.pattern) ? 'low' : 'high',
      updatedAt: now,
    }
  }
  // 保留已审核的开放性问答（解析不应覆盖用户草稿）
  const empty = emptyTemplate()
  template.open_answers = empty.open_answers

  if (low.size > 0) notes.push(`有 ${low.size} 个字段被标记为「拿不准」，请重点核对`)
  return { template, lowConfidence: Array.from(low), notes, model: result.model, elapsedMs: result.elapsedMs }
}

/* ------------------------------------------------------------------ */
/* 2. 字段对齐兜底                                                     */
/* ------------------------------------------------------------------ */

export interface LlmAlignment {
  fieldId: string
  pattern: string
  confidence: number
  reason: string
}

const ALIGN_SYSTEM = `你是表单字段对齐助手。给定网页表单字段和简历模板字段清单，判断每个网页字段对应哪个模板字段路径。

规则：
1. 只在清单里选路径；确实没有对应项就返回空字符串 ""。
2. confidence 用 0~1 表示把握程度；不确定就低于 0.6。
3. reason 用一句话说明依据（不超过 30 字）。
4. 只输出 JSON：{"mappings":[{"fieldId":"","pattern":"","confidence":0,"reason":""}]}`

export async function alignWithLlm(
  fields: FormField[],
  options: { blockHints?: Record<string, string[]> } = {},
): Promise<LlmAlignment[]> {
  if (fields.length === 0) return []
  const candidates = candidatePatterns()
  const fieldPayload = fields.map((f) => ({
    fieldId: f.id,
    label: f.label || f.placeholder || f.name || f.domId,
    control: f.control,
    options: f.options.slice(0, 12).map((o) => o.text),
    required: f.required,
    section: f.section || f.blockKey || '',
    blockIndex: f.blockIndex,
    hint: options.blockHints?.[f.id] ?? [],
  }))

  const result = await complete({
    system: ALIGN_SYSTEM,
    user: `【模板字段清单（pattern=中文名：常见写法）】\n${candidates
      .map((c) => `${c.pattern}=${c.label}：${c.aliases.join('/')}`)
      .join('\n')}\n\n【网页字段】\n${JSON.stringify(fieldPayload)}`,
    json: true,
    tier: 'fast',
    temperature: 0,
    timeoutMs: 90_000,
  })

  const data = (result.data ?? {}) as { mappings?: unknown }
  if (!Array.isArray(data.mappings)) return []
  const valid = new Set(candidates.map((c) => c.pattern))
  return data.mappings
    .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
    .map((m) => ({
      fieldId: String(m.fieldId ?? ''),
      pattern: valid.has(String(m.pattern ?? '')) ? String(m.pattern) : '',
      confidence: Number(m.confidence ?? 0) || 0,
      reason: String(m.reason ?? '').slice(0, 60),
    }))
    .filter((m) => m.fieldId && m.pattern)
}

/* ------------------------------------------------------------------ */
/* 3. 开放性问答起草                                                   */
/* ------------------------------------------------------------------ */

export interface OpenQuestion {
  fieldId: string
  label: string
  /** 页面上的完整题目文本（可能比 label 长） */
  prompt: string
  maxLength?: number
}

export interface OpenDraft {
  fieldId: string
  draft: string
  basis: string[]
}

const DRAFT_SYSTEM = `你是求职文书助手。根据候选人的简历事实，为网申的开放性问题起草回答。

硬性规则：
1. 只能使用给定的事实清单里的信息，**禁止新增经历、禁止编造数字、头衔、学校、公司或时间**。
2. 语气真诚、具体，避免空话套话；不要出现「尊敬的」「敬爱的」这类寒暄。
3. 长度控制在 150~300 字（题目有字数限制时遵守限制）。
4. basis 里列出你引用了哪些事实（用事实的路径表示）。
5. 只输出 JSON：{"drafts":[{"fieldId":"","draft":"","basis":["路径"]}]}`

export async function draftOpenAnswers(
  questions: OpenQuestion[],
  template: ResumeTemplate,
  context: { pageTitle?: string; url?: string } = {},
): Promise<OpenDraft[]> {
  if (questions.length === 0) return []
  const facts = listLeafEntries(template)
    .filter((e) => !e.sensitive && !e.needsApproval)
    .map((e) => `${e.path}｜${e.label}｜${e.value.slice(0, 200)}`)
  if (facts.length === 0) return []

  const result = await complete({
    system: DRAFT_SYSTEM,
    user: `【事实清单】\n${facts.join('\n')}\n\n【页面信息】\n标题：${context.pageTitle ?? ''}\n网址：${context.url ?? ''}\n\n【问题】\n${JSON.stringify(
      questions.map((q) => ({ fieldId: q.fieldId, question: q.prompt || q.label, maxLength: q.maxLength ?? 0 })),
    )}`,
    json: true,
    tier: 'pro',
    temperature: 0.3,
    timeoutMs: 180_000,
  })

  const data = (result.data ?? {}) as { drafts?: unknown }
  if (!Array.isArray(data.drafts)) return []
  return data.drafts
    .filter((d): d is Record<string, unknown> => typeof d === 'object' && d !== null)
    .map((d) => ({
      fieldId: String(d.fieldId ?? ''),
      draft: String(d.draft ?? '').trim(),
      basis: Array.isArray(d.basis) ? d.basis.map((b) => String(b)) : [],
    }))
    .filter((d) => d.fieldId && d.draft)
}

/* ------------------------------------------------------------------ */
/* 4. 填充失败修复                                                     */
/* ------------------------------------------------------------------ */

export interface RepairRequest {
  fieldId: string
  label: string
  control: string
  options: string[]
  expected: string
  actual: string
  reason: string
}

export interface RepairSuggestion {
  fieldId: string
  value: string
  optionText?: string
  reason: string
}

const REPAIR_SYSTEM = `你是表单填充修复助手。某个字段填充失败或校验不通过，请给出修正后的值。

规则：
1. 只能从给定的事实里取词，**不要编造**；如果选项里有语义等价的写法，优先选它。
2. 日期按控件要求改写格式（如 YYYY-MM-DD）。
3. 确实无法修复就返回空字符串。
4. 只输出 JSON：{"fixes":[{"fieldId":"","value":"","optionText":"","reason":""}]}`

export async function repairFill(
  failures: RepairRequest[],
  template: ResumeTemplate,
): Promise<RepairSuggestion[]> {
  if (failures.length === 0) return []
  const facts = listLeafEntries(template)
    .filter((e) => !e.sensitive)
    .map((e) => `${e.path}｜${e.label}｜${e.value.slice(0, 160)}`)

  const result = await complete({
    system: REPAIR_SYSTEM,
    user: `【事实清单】\n${facts.join('\n')}\n\n【失败字段】\n${JSON.stringify(failures)}`,
    json: true,
    tier: 'fast',
    temperature: 0,
    timeoutMs: 90_000,
  })

  const data = (result.data ?? {}) as { fixes?: unknown }
  if (!Array.isArray(data.fixes)) return []
  return data.fixes
    .filter((f): f is Record<string, unknown> => typeof f === 'object' && f !== null)
    .map((f) => ({
      fieldId: String(f.fieldId ?? ''),
      value: String(f.value ?? '').trim(),
      optionText: f.optionText === undefined ? undefined : String(f.optionText),
      reason: String(f.reason ?? '').slice(0, 80),
    }))
    .filter((f) => f.fieldId && f.value)
}

/** JSON 解析失败时的一次「修复重试」：把报错原文回喂给模型 */
export async function repairJson(rawContent: string, schemaHint: string): Promise<unknown> {
  const result = await complete({
    system: '你是 JSON 修复助手。把给定文本修复成合法 JSON，只输出 JSON，不要解释。',
    user: `【目标结构】\n${schemaHint}\n\n【待修复文本】\n${rawContent.slice(0, 8000)}`,
    json: true,
    tier: 'fast',
    temperature: 0,
    timeoutMs: 60_000,
  })
  return result.data
}

export function isBadJsonError(err: unknown): err is LlmError {
  return err instanceof LlmError && err.code === 'BAD_JSON'
}

export { OPEN_ANSWER_FIELDS }
