/**
 * 模板字段路径工具。
 *
 * 路径写法：
 * - 单例对象：`profile.name`、`skills.language_ability`
 * - 数组元素：`educations[0].school`
 * - 开放性问答：`open_answers.self_intro`（实际取值在 `.value`，状态在 `.status`）
 * - 自定义补充：`custom_fields[0].label` / `custom_fields[0].value`
 */
import { getFieldDef, getSection, SECTIONS, type SectionKey } from './fields.ts'
import type { OpenAnswer, ResumeTemplate } from './types.ts'

export interface PathSegment {
  key: string
  index?: number
}

const SEGMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\d+)\])?$/

export function parsePath(path: string): PathSegment[] | null {
  const parts = path.split('.')
  const out: PathSegment[] = []
  for (const part of parts) {
    const m = SEGMENT_RE.exec(part.trim())
    if (!m) return null
    out.push(m[2] === undefined ? { key: m[1] } : { key: m[1], index: Number(m[2]) })
  }
  return out.length > 0 ? out : null
}

/** 解析含 `[i]` 通配的路径（敏感判断、字段定义查找用），通配按下标 0 处理 */
function parsePatternPath(path: string): PathSegment[] | null {
  return parsePath(path.replace(/\[i\]/g, '[0]'))
}

export function formatPath(segments: PathSegment[]): string {
  return segments
    .map((s) => (s.index === undefined ? s.key : `${s.key}[${s.index}]`))
    .join('.')
}

/** 把 `educations[0].school` 归一化为 `educations[i].school` */
export function toPattern(path: string): string {
  return path.replace(/\[\d+\]/g, '[i]')
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function resolveParent(root: unknown, segments: PathSegment[]): unknown {
  let cur: unknown = root
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]
    if (!isRecord(cur) && !Array.isArray(cur)) return undefined
    let next: unknown
    if (Array.isArray(cur)) {
      next = seg.index === undefined ? undefined : cur[seg.index]
    } else {
      next = (cur as Record<string, unknown>)[seg.key]
      // `educations[0]`：先取数组再按下标定位
      if (seg.index !== undefined) {
        next = Array.isArray(next) ? next[seg.index] : undefined
      }
    }
    cur = next
  }
  return cur
}

function isOpenAnswer(v: unknown): v is OpenAnswer {
  return isRecord(v) && typeof v.value === 'string' && typeof v.status === 'string'
}

interface LeafLocation {
  container: Record<string | number, unknown>
  key: string | number
}

/** 定位叶子所在的容器与键；路径不存在时返回 null（不静默创建） */
function locateLeaf(template: ResumeTemplate, path: string): LeafLocation | null {
  const segments = parsePath(path)
  if (!segments) return null
  const parent = resolveParent(template, segments)
  const last = segments[segments.length - 1]

  if (Array.isArray(parent)) {
    if (last.index === undefined) return null
    return { container: parent as unknown as Record<string | number, unknown>, key: last.index }
  }
  if (!isRecord(parent)) return null
  if (last.index === undefined) {
    return { container: parent, key: last.key }
  }
  const arr = parent[last.key]
  if (!Array.isArray(arr)) return null
  return { container: arr as unknown as Record<string | number, unknown>, key: last.index }
}

/** 读取叶子字符串值；路径不存在或类型不符时返回 undefined */
export function getLeafString(template: ResumeTemplate, path: string): string | undefined {
  const loc = locateLeaf(template, path)
  if (!loc) return undefined
  const value = loc.container[loc.key]
  if (typeof value === 'string') return value
  if (isOpenAnswer(value)) return value.value
  return undefined
}

/**
 * 写入叶子字符串值（原地修改，调用方负责先克隆）。
 * - 开放性问答：只改 `.value`；原状态为 empty 时视为用户手填，置为 approved；draft 保持 draft，需显式审核。
 * - 目标路径不存在（数组越界等）时返回 false，不静默创建。
 */
export function setLeafString(template: ResumeTemplate, path: string, value: string): boolean {
  const loc = locateLeaf(template, path)
  if (!loc) return false
  const cur = loc.container[loc.key]
  if (typeof cur === 'string') {
    loc.container[loc.key] = value
    return true
  }
  if (isOpenAnswer(cur)) {
    cur.value = value
    if (cur.status === 'empty') cur.status = 'approved'
    return true
  }
  return false
}

export interface LeafEntry {
  path: string
  pattern: string
  section: SectionKey
  fieldKey: string
  label: string
  value: string
  sensitive: boolean
  /** 开放性问答且尚未审核通过（draft / empty） */
  needsApproval: boolean
}

/** 遍历模板里所有非空叶子字段（对齐与解析 prompt 的输入） */
export function listLeafEntries(template: ResumeTemplate): LeafEntry[] {
  const out: LeafEntry[] = []

  for (const section of SECTIONS) {
    const container: unknown = (template as unknown as Record<string, unknown>)[section.key]
    const push = (index: number | undefined, fieldKey: string, value: string) => {
      if (!value.trim()) return
      const def = getFieldDef(section.key, fieldKey)
      const path =
        index === undefined
          ? `${section.key}.${fieldKey}`
          : `${section.key}[${index}].${fieldKey}`
      out.push({
        path,
        pattern: toPattern(path),
        section: section.key,
        fieldKey,
        label: def?.label ?? fieldKey,
        value,
        sensitive: Boolean(section.sensitive || def?.sensitive || def?.requiresConfirm),
        needsApproval: false,
      })
    }

    if (section.shape === 'array') {
      if (!Array.isArray(container)) continue
      container.forEach((item, index) => {
        if (!isRecord(item)) return
        for (const field of section.fields) {
          const v = item[field.key]
          if (typeof v === 'string') push(index, field.key, v)
        }
      })
    } else if (isRecord(container)) {
      for (const field of section.fields) {
        const v = container[field.key]
        if (typeof v === 'string') push(undefined, field.key, v)
      }
    }
  }

  for (const [key, answer] of Object.entries(template.open_answers ?? {})) {
    if (!isOpenAnswer(answer) || !answer.value.trim()) continue
    const path = `open_answers.${key}`
    out.push({
      path,
      pattern: path,
      section: 'open_answers',
      fieldKey: key,
      label: '开放性问答',
      value: answer.value,
      sensitive: false,
      needsApproval: answer.status !== 'approved',
    })
  }

  template.custom_fields?.forEach((item, index) => {
    if (item?.value?.trim()) {
      out.push({
        path: `custom_fields[${index}].value`,
        pattern: 'custom_fields[i].value',
        section: 'custom_fields',
        fieldKey: 'value',
        label: item.label || '自定义补充',
        value: item.value,
        sensitive: false,
        needsApproval: false,
      })
    }
  })

  return out
}

/** 路径是否命中敏感字段（对齐后判断是否需要用户确认） */
export function isSensitivePath(path: string): boolean {
  const segments = parsePatternPath(toPattern(path))
  if (!segments || segments.length < 2) return false
  const [sectionSeg, fieldSeg] = segments
  const section = getSection(sectionSeg.key as SectionKey)
  if (!section) return false
  if (section.sensitive) return true
  const def = getFieldDef(section.key, fieldSeg.key)
  return Boolean(def?.sensitive || def?.requiresConfirm)
}

/** 路径对应的中文名（预览表与日志用） */
export function pathLabel(path: string): string {
  const segments = parsePath(path)
  if (!segments || segments.length < 2) return path
  const [sectionSeg, fieldSeg] = segments
  if (sectionSeg.key === 'open_answers') return '开放性问答'
  const section = getSection(sectionSeg.key as SectionKey)
  const def = section?.fields.find((x) => x.key === fieldSeg.key)
  const name = def?.label ?? fieldSeg.key
  if (sectionSeg.index === undefined) return name
  return `${section?.label ?? sectionSeg.key}#${sectionSeg.index + 1} · ${name}`
}
