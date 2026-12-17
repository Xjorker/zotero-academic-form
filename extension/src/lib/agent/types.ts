/**
 * 填表 Agent 的共享类型：页面扫描结果、填充指令、校验结果、对齐计划。
 * content script 与 Side Panel 共用（content script 以 IIFE 单独打包）。
 */

/** 控件类型（自定义下拉统一归为 custom-select） */
export type FieldControl =
  | 'text'
  | 'textarea'
  | 'select'
  | 'custom-select'
  | 'radio'
  | 'checkbox'
  | 'file'
  | 'date'

export interface FieldOption {
  value: string
  text: string
}

/** 页面上的一个可填字段 */
export interface FormField {
  /** 扫描时分配的稳定 ID（本轮扫描内有效） */
  id: string
  /** DOM 顺序 */
  index: number
  control: FieldControl
  /** 原始标签名与 type */
  tag: string
  inputType: string
  name: string
  domId: string
  /** 归一化前的原始标签文本 */
  label: string
  /** 标签来源，便于排查误判 */
  labelSource:
    | 'label-for'
    | 'aria-label'
    | 'aria-labelledby'
    | 'placeholder'
    | 'title'
    | 'table-header'
    | 'nearby-text'
    | 'name'
    | 'id'
    | 'none'
  placeholder: string
  required: boolean
  disabled: boolean
  readOnly: boolean
  hidden: boolean
  /** 当前值（用于判断是否已有内容、是否需要覆盖） */
  currentValue: string
  options: FieldOption[]
  /** 约束 */
  pattern: string
  maxLength: number
  min: string
  max: string
  /** 所在区块标题（fieldset legend / 最近的小标题 / 表格行首） */
  section: string
  /** 可重复区块的序号（0 起），用于多段经历对齐 */
  blockIndex: number
  /** 可重复区块的类型名（如「教育经历」） */
  blockKey: string
  /** 是否属于可重复区块 */
  inRepeatableBlock: boolean
  /** 重新定位用的 CSS 选择器 */
  selector: string
}

export interface ScanResult {
  url: string
  title: string
  fields: FormField[]
  /** 页面使用的 UI 框架特征 */
  framework: 'react' | 'vue' | 'angular' | 'none'
  /** 扫描过程中的告警（如存在 iframe、shadow DOM） */
  warnings: string[]
}

/** 一条填充指令 */
export interface FillItem {
  fieldId: string
  value: string
  /** select / radio / checkbox 需要按文本匹配选项 */
  optionText?: string
  /** 日期字段的目标格式，如 YYYY-MM-DD / YYYY-MM / YYYY */
  dateFormat?: string
}

export interface FillOutcome {
  fieldId: string
  ok: boolean
  /** 回读到的实际值 */
  actual: string
  expected: string
  reason?: string
}

/** 页面校验错误（填充后扫描） */
export interface PageError {
  fieldId?: string
  message: string
}

export interface FillResult {
  outcomes: FillOutcome[]
  errors: PageError[]
  /** 因控件不可用而跳过的字段 */
  skipped: Array<{ fieldId: string; reason: string }>
}

/** 对齐命中级别 */
export type MatchLevel = 'memory' | 'exact' | 'fuzzy' | 'llm' | 'manual' | 'none'

/** 一条对齐计划 */
export interface PlanItem {
  fieldId: string
  fieldLabel: string
  /** 模板路径；未对齐时为空 */
  path: string
  /** 展示名 */
  pathLabel: string
  value: string
  level: MatchLevel
  confidence: number
  /** 敏感字段：默认不填，需用户勾选 */
  sensitive: boolean
  /** 需要用户确认（低置信度 / 多段经历的第 2 段以后 / 开放性问答草稿） */
  needsConfirm: boolean
  /** 待人工补充（模板为空或页面必填但无对应字段） */
  missing: boolean
  /** 是否开放性问答 */
  openAnswer: boolean
  /** 开放性问答草稿依据 */
  basis: string[]
  /** LLM 给出的理由 */
  reason?: string
  /** 填充时的控件类型与选项提示 */
  control: FieldControl
  options: FieldOption[]
  required: boolean
}

/** 用户在预览界面的决策 */
export interface UserDecision {
  fieldId: string
  /** 是否填充 */
  approved: boolean
  /** 用户改过的值（undefined 表示不改） */
  value?: string
  /** 用户改过的模板路径（undefined 表示不改） */
  path?: string
}

export interface AgentReport {
  totalFields: number
  aligned: number
  filled: number
  failed: number
  skipped: number
  manual: number
  pageErrors: string[]
  notes: string[]
}
