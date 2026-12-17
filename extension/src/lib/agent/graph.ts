/**
 * 智能填表 Agent（LangGraph StateGraph）。
 *
 * 编排（带条件边与重试环）：
 *   START → scan → align ─┬─(有未命中)→ llm_align ─┐
 *                         └───────────────→ plan ←─┘
 *   plan → draft → [人工审核：静态中断在 fill 之前] → fill → verify
 *                                   ↑                     │
 *                                   └── repair ←─(失败且未超重试)┤
 *                                                                └→ report → END
 *
 * 浏览器环境的两个关键取舍：
 *   1. 不用 `interrupt()`（它依赖 AsyncLocalStorage，浏览器没有），
 *      改用编译期静态中断 `interruptBefore: ['fill']` + `updateState` 写回用户决策；
 *   2. 全流程状态落在 IndexedDB checkpointer，Side Panel 关闭或 SW 被回收后可续跑。
 */
import { Annotation, END, START, StateGraph } from '@langchain/langgraph/web'
import { getSharedSaver } from './checkpointer.ts'
import {
  concretizePath,
  isRepeatablePattern,
  matchByRules,
  normalizeLabel,
} from './align.ts'
import {
  alignWithLlm,
  draftOpenAnswers,
  repairFill,
  type OpenQuestion,
  type RepairRequest,
} from './llmTasks.ts'
import type {
  FillItem,
  FillOutcome,
  FormField,
  PageError,
  PlanItem,
  UserDecision,
  AgentReport,
} from './types.ts'
import {
  getLeafString,
  isSensitivePath,
  listLeafEntries,
  pathLabel,
  type ResumeTemplate,
} from '../template/index.ts'
import { getMappingMemory, setMappingMemory, getResumeTemplate } from '../storage.ts'

/** 页面操作适配层：由 runner 注入（图本身不直接依赖 chrome API，便于测试） */
export interface PageBridge {
  scan(): Promise<{ fields: FormField[]; url: string; title: string; warnings: string[] }>
  fill(items: FillItem[]): Promise<{ outcomes: FillOutcome[]; errors: PageError[] }>
  clearMarks(): Promise<void>
}

const MAX_FILL_ATTEMPTS = 3

export const AgentState = Annotation.Root({
  tabId: Annotation<number>({ reducer: (_x, y) => y, default: () => 0 }),
  pageUrl: Annotation<string>({ reducer: (_x, y) => y, default: () => '' }),
  pageTitle: Annotation<string>({ reducer: (_x, y) => y, default: () => '' }),
  domain: Annotation<string>({ reducer: (_x, y) => y, default: () => '' }),
  fields: Annotation<FormField[]>({ reducer: (_x, y) => y, default: () => [] }),
  /** 规则未命中或把握较低、需要 LLM 兜底的字段 */
  pendingLlm: Annotation<FormField[]>({ reducer: (_x, y) => y, default: () => [] }),
  template: Annotation<ResumeTemplate | null>({ reducer: (_x, y) => y, default: () => null }),
  memory: Annotation<Record<string, string>>({ reducer: (_x, y) => y, default: () => ({}) }),
  plan: Annotation<PlanItem[]>({ reducer: (_x, y) => y, default: () => [] }),
  decisions: Annotation<UserDecision[]>({ reducer: (_x, y) => y, default: () => [] }),
  repairOverrides: Annotation<Record<string, { value: string; optionText?: string; reason: string }>>({
    reducer: (x, y) => ({ ...x, ...y }),
    default: () => ({}),
  }),
  outcomes: Annotation<FillOutcome[]>({ reducer: (_x, y) => y, default: () => [] }),
  pageErrors: Annotation<PageError[]>({ reducer: (_x, y) => y, default: () => [] }),
  attempts: Annotation<number>({ reducer: (_x, y) => y, default: () => 0 }),
  phase: Annotation<string>({ reducer: (_x, y) => y, default: () => 'init' }),
  log: Annotation<string[]>({ reducer: (x, y) => x.concat(y), default: () => [] }),
  notes: Annotation<string[]>({ reducer: (x, y) => x.concat(y), default: () => [] }),
  report: Annotation<AgentReport | null>({ reducer: (_x, y) => y, default: () => null }),
})

export type AgentStateType = typeof AgentState.State

function domainOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/** 把规则/LLM 命中落成具体路径与取值 */
function buildPlanItem(
  field: FormField,
  pattern: string,
  level: PlanItem['level'],
  confidence: number,
  template: ResumeTemplate,
  reason?: string,
): PlanItem {
  const path = isRepeatablePattern(pattern) ? concretizePath(pattern, field.blockIndex) : pattern
  const raw = getLeafString(template, path)
  const openAnswer = path.startsWith('open_answers.')
  const sensitive = isSensitivePath(path)
  const value = raw ?? ''
  const missing = !value.trim()
  const lowConfidence = level === 'fuzzy' ? confidence < 0.85 : level === 'llm' ? confidence < 0.75 : false
  const needsConfirm =
    sensitive ||
    lowConfidence ||
    openAnswer ||
    (field.inRepeatableBlock && field.blockIndex > 0)

  return {
    fieldId: field.id,
    fieldLabel: field.label || field.placeholder || field.name || field.domId || '(无标签)',
    path,
    pathLabel: pathLabel(path),
    value,
    level,
    confidence,
    sensitive,
    needsConfirm,
    missing,
    openAnswer,
    basis: [],
    reason,
    control: field.control,
    options: field.options,
    required: field.required,
  }
}

export function createFillGraph(bridge: PageBridge) {
  const saver = getSharedSaver()

  const scan = async (state: AgentStateType) => {
    const result = await bridge.scan()
    const template = await getResumeTemplate()
    const domain = domainOf(result.url)
    const memory = (await getMappingMemory())[domain] ?? {}
    const log = [`扫描到 ${result.fields.length} 个字段（${result.title || result.url}）`]
    if (result.warnings.length > 0) log.push(...result.warnings.map((w) => `提示：${w}`))
    return {
      fields: result.fields,
      pageUrl: result.url,
      pageTitle: result.title,
      domain,
      template,
      memory,
      phase: 'scanned',
      log,
      plan: [],
      decisions: [],
      outcomes: [],
      pageErrors: [],
      attempts: 0,
      repairOverrides: {},
      report: null,
    }
  }

  const align = async (state: AgentStateType) => {
    const template = state.template
    if (!template) return { phase: 'error', log: ['模板为空'], plan: [] }

    const plan: PlanItem[] = []
    const unmatched: FormField[] = []
    const weak: FormField[] = []

    for (const field of state.fields) {
      const match = matchByRules(field, state.memory)
      if (!match) {
        unmatched.push(field)
        continue
      }
      plan.push(buildPlanItem(field, match.pattern, match.level, match.score, template, `命中「${match.matchedAlias}」`))
      if (match.level === 'fuzzy' && match.score < 0.8) weak.push(field)
    }

    return {
      plan,
      pendingLlm: [...unmatched, ...weak],
      phase: 'aligned',
      log: [
        `规则对齐：命中 ${plan.length} 个，未命中 ${unmatched.length} 个` +
          (weak.length > 0 ? `，其中 ${weak.length} 个把握较低` : ''),
      ],
    }
  }

  const llmAlign = async (state: AgentStateType) => {
    const template = state.template
    const pending = state.pendingLlm ?? []
    if (!template || pending.length === 0) return { phase: 'llm_aligned', log: [] }

    const byId = new Map(state.fields.map((f) => [f.id, f]))

    let alignments: Awaited<ReturnType<typeof alignWithLlm>> = []
    try {
      alignments = await alignWithLlm(pending)
      console.info('[resume-filler] LLM 兜底对齐', JSON.stringify(alignments))
    } catch (err) {
      return { phase: 'llm_aligned', log: [`LLM 兜底对齐失败：${(err as Error).message}`] }
    }

    const plan = [...state.plan]
    const existing = new Set(plan.map((p) => p.fieldId))
    let added = 0
    for (const a of alignments) {
      const field = byId.get(a.fieldId)
      if (!field || existing.has(a.fieldId)) continue
      plan.push(buildPlanItem(field, a.pattern, 'llm', a.confidence, template, a.reason))
      added += 1
    }
    plan.sort((a, b) => {
      const fa = byId.get(a.fieldId)?.index ?? 0
      const fb = byId.get(b.fieldId)?.index ?? 0
      return fa - fb
    })

    return {
      plan,
      phase: 'llm_aligned',
      log: [`LLM 兜底对齐：新增 ${added} 个字段映射`],
    }
  }

  const planNode = async (state: AgentStateType) => {
    const template = state.template
    if (!template) return { phase: 'error', log: ['模板为空'] }

    const filled = listLeafEntries(template).length
    const missing = state.plan.filter((p) => p.missing).length
    const needConfirm = state.plan.filter((p) => p.needsConfirm).length
    return {
      phase: 'planned',
      log: [
        `模板可用字段 ${filled} 个；本页待人工补充 ${missing} 个，需确认 ${needConfirm} 个`,
      ],
    }
  }

  const draft = async (state: AgentStateType) => {
    const template = state.template
    if (!template) return { phase: 'drafted', log: [] }

    const questions: OpenQuestion[] = state.plan
      .filter((p) => p.openAnswer && (p.missing || p.level !== 'exact'))
      .map((p) => ({ fieldId: p.fieldId, label: p.fieldLabel, prompt: p.fieldLabel }))

    if (questions.length === 0) return { phase: 'drafted', log: [] }

    try {
      const drafts = await draftOpenAnswers(questions, template, {
        pageTitle: state.pageTitle,
        url: state.pageUrl,
      })
      console.info('[resume-filler] 问答起草', JSON.stringify(drafts.map((d) => ({ id: d.fieldId, len: d.draft.length }))))
      const byId = new Map(drafts.map((d) => [d.fieldId, d]))
      const plan = state.plan.map((p) => {
        const d = byId.get(p.fieldId)
        if (!d) return p
        return { ...p, value: d.draft, basis: d.basis, needsConfirm: true, missing: false, reason: 'LLM 起草，待你审核' }
      })
      return {
        plan,
        phase: 'drafted',
        log: [`已为 ${drafts.length} 个开放性问题起草答案（需你审核后才填入）`],
      }
    } catch (err) {
      return { phase: 'drafted', log: [`开放性问题起草失败：${(err as Error).message}`] }
    }
  }

  const fill = async (state: AgentStateType) => {
    const decisionMap = new Map(state.decisions.map((d) => [d.fieldId, d]))
    const items: FillItem[] = []
    const skipped: string[] = []

    for (const item of state.plan) {
      const decision = decisionMap.get(item.fieldId)
      const override = state.repairOverrides[item.fieldId]
      // 用户改过映射时，按新路径重新取值
      const remapped =
        decision?.path && decision.path !== item.path && state.template
          ? (getLeafString(state.template, decision.path) ?? '')
          : undefined
      const value = override?.value ?? decision?.value ?? remapped ?? item.value
      const approved = decision
        ? decision.approved
        : !item.sensitive && !item.needsConfirm && !item.missing && Boolean(item.value.trim())

      if (!approved) {
        skipped.push(item.fieldLabel)
        continue
      }
      if (!value.trim()) {
        skipped.push(item.fieldLabel)
        continue
      }

      const field = state.fields.find((f) => f.id === item.fieldId)
      items.push({
        fieldId: item.fieldId,
        value,
        optionText:
          override?.optionText ??
          (field && field.options.length > 0 ? value : undefined),
        dateFormat: field?.inputType === 'month' ? 'YYYY-MM' : field?.inputType === 'date' ? 'YYYY-MM-DD' : undefined,
      })
    }

    if (items.length === 0) {
      return {
        phase: 'filled',
        outcomes: [],
        pageErrors: [],
        attempts: state.attempts + 1,
        log: ['没有可填充的字段（全部未确认或无取值）'],
      }
    }

    const result = await bridge.fill(items)
    const ok = result.outcomes.filter((o) => o.ok).length
    return {
      outcomes: result.outcomes,
      pageErrors: result.errors,
      attempts: state.attempts + 1,
      phase: 'filled',
      log: [`填充 ${items.length} 项：成功 ${ok}，失败 ${result.outcomes.length - ok}`],
      notes: skipped.length > 0 ? [`未填充 ${skipped.length} 项（需确认或无取值）`] : [],
    }
  }

  const verify = async (state: AgentStateType) => {
    const failed = state.outcomes.filter((o) => !o.ok)
    const errors = state.pageErrors
    const log: string[] = []
    if (failed.length > 0) log.push(`回读校验未通过 ${failed.length} 项`)
    if (errors.length > 0) log.push(`页面报出 ${errors.length} 条校验错误`)
    if (failed.length === 0 && errors.length === 0) log.push('回读校验全部通过')
    return { phase: 'verified', log }
  }

  const repair = async (state: AgentStateType) => {
    const template = state.template
    if (!template) return { phase: 'repaired', log: [] }

    const byId = new Map(state.fields.map((f) => [f.id, f]))
    const requests: RepairRequest[] = state.outcomes
      .filter((o) => !o.ok)
      .map((o) => {
        const field = byId.get(o.fieldId)
        const planItem = state.plan.find((p) => p.fieldId === o.fieldId)
        return {
          fieldId: o.fieldId,
          label: planItem?.fieldLabel ?? field?.label ?? '',
          control: field?.control ?? 'text',
          options: (field?.options ?? []).map((opt) => opt.text).slice(0, 20),
          expected: o.expected,
          actual: o.actual,
          reason: o.reason ?? '',
        }
      })
      .filter((r) => r.reason !== '文件上传需手动选择')

    if (requests.length === 0) return { phase: 'repaired', log: ['失败项无法自动修复（需手动处理）'] }

    try {
      const fixes = await repairFill(requests, template)
      const overrides: Record<string, { value: string; optionText?: string; reason: string }> = {}
      for (const fix of fixes) {
        overrides[fix.fieldId] = { value: fix.value, optionText: fix.optionText, reason: fix.reason }
      }
      return {
        repairOverrides: overrides,
        phase: 'repaired',
        log: [`LLM 给出 ${fixes.length} 项修复建议，准备重试`],
      }
    } catch (err) {
      return { phase: 'repaired', log: [`修复建议获取失败：${(err as Error).message}`] }
    }
  }

  const report = async (state: AgentStateType) => {
    const filled = state.outcomes.filter((o) => o.ok).length
    const failed = state.outcomes.filter((o) => !o.ok).length
    const skipped = state.plan.length - state.outcomes.length

    // 用户手工改过映射的，记进纠错记忆
    const corrections = state.decisions.filter((d) => d.path)
    if (corrections.length > 0 && state.domain) {
      const all = await getMappingMemory()
      const domainMemory = { ...(all[state.domain] ?? {}) }
      for (const d of corrections) {
        const item = state.plan.find((p) => p.fieldId === d.fieldId)
        if (item && d.path) domainMemory[item.fieldLabel] = d.path
      }
      all[state.domain] = domainMemory
      await setMappingMemory(all)
    }

    const report: AgentReport = {
      totalFields: state.fields.length,
      aligned: state.plan.filter((p) => p.path).length,
      filled,
      failed,
      skipped,
      manual: state.plan.filter((p) => p.missing || p.needsConfirm).length,
      pageErrors: state.pageErrors.map((e) => e.message),
      notes: state.notes,
    }

    await bridge.clearMarks().catch(() => undefined)
    return {
      report,
      phase: 'done',
      log: [
        `完成：已填 ${filled} 项，失败 ${failed} 项，待人工 ${report.manual} 项`,
        ...(corrections.length > 0 ? [`已记住 ${corrections.length} 条映射纠正`] : []),
      ],
    }
  }

  return new StateGraph(AgentState)
    .addNode('scan', scan)
    .addNode('align', align)
    .addNode('llm_align', llmAlign)
    .addNode('build_plan', planNode)
    .addNode('draft', draft)
    .addNode('fill', fill)
    .addNode('verify', verify)
    .addNode('repair', repair)
    .addNode('summarize', report)
    .addEdge(START, 'scan')
    .addConditionalEdges('scan', (state: AgentStateType) => (state.fields.length === 0 ? 'report' : 'align'), {
      align: 'align',
      report: 'summarize',
    })
    .addConditionalEdges(
      'align',
      (state: AgentStateType) => ((state.pendingLlm?.length ?? 0) > 0 ? 'llm_align' : 'plan'),
      { llm_align: 'llm_align', plan: 'build_plan' },
    )
    .addEdge('llm_align', 'build_plan')
    .addEdge('build_plan', 'draft')
    .addEdge('draft', 'fill')
    .addEdge('fill', 'verify')
    .addConditionalEdges(
      'verify',
      (state: AgentStateType) => {
        const failed = state.outcomes.some((o) => !o.ok)
        const hasErrors = state.pageErrors.length > 0
        return failed && state.attempts < MAX_FILL_ATTEMPTS ? 'repair' : 'report'
      },
      { repair: 'repair', report: 'summarize' },
    )
    .addEdge('repair', 'fill')
    .addEdge('summarize', END)
    .compile({ checkpointer: saver, interruptBefore: ['fill'] })
}

export { MAX_FILL_ATTEMPTS, normalizeLabel }
