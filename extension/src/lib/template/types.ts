/**
 * 内置固定简历模板 —— 类型定义（方案 §3）。
 *
 * 约定：
 * - 结构固定、字段可空；多段经历用数组，按 end_date 倒序（未结束填「至今」）。
 * - 字段值本身是纯字符串，便于与 LLM 抽取结果直接合并；
 *   `source` / `evidence` 等元信息集中放在 `meta` 里，按「字段路径」索引（见 paths.ts）。
 * - 开放性问答单独带状态机：draft 不参与填充，必须用户审核为 approved（方案 §4.5）。
 */

export const TEMPLATE_VERSION = 2

/** 字段来源：parsed = LLM 解析所得；user = 用户手填或校对过（优先于解析值） */
export type FieldSource = 'parsed' | 'user'

export interface FieldMeta {
  source: FieldSource
  /** 解析时对应的简历原文片段，便于人工核对（不编造原则的证据） */
  evidence?: string
  /** 解析置信度提示：low 的字段在校对界面重点标出 */
  confidence?: 'high' | 'low'
  updatedAt?: string
}

/** 基本信息 */
export interface Profile {
  name: string
  name_en: string
  gender: string
  birth_date: string
  ethnicity: string
  political_status: string
  native_place: string
  current_city: string
  address: string
  zip_code: string
  phone: string
  email: string
  wechat: string
  /** 敏感：默认不自动填充 */
  id_card: string
  highest_degree: string
  graduation_date: string
  expected_city: string
  expected_position: string
  /** 敏感 */
  expected_salary: string
  available_date: string
  /** 敏感：是否接受出差 / 加班 / 调剂 */
  accept_travel: string
  accept_overtime: string
  accept_relocation: string
  marital_status: string
  health: string
  github: string
  blog: string
  portfolio: string
}

export interface Education {
  school: string
  college: string
  major: string
  /** 学历（本科 / 硕士研究生 / 博士研究生） */
  degree: string
  /** 学位（学士 / 硕士 / 博士） */
  degree_type: string
  start_date: string
  end_date: string
  /** 是否全日制 */
  full_time: string
  gpa: string
  /** 排名 / 百分比 */
  rank: string
  advisor: string
  research_area: string
  courses: string
  city: string
}

export interface Internship {
  company: string
  department: string
  position: string
  /** 实习 / 全职工作（部分网申把正式工作经历也放在这一栏） */
  type: string
  city: string
  start_date: string
  end_date: string
  /** 工作内容 */
  description: string
  /** 业绩成果 */
  achievements: string
  /** 敏感：证明人及电话 */
  reference: string
}

export interface Project {
  name: string
  role: string
  start_date: string
  end_date: string
  description: string
  /** 主要成果 */
  results: string
  tech_stack: string
  url: string
}

export interface Research {
  title: string
  role: string
  start_date: string
  end_date: string
  /** 资助来源 */
  funding: string
  results: string
}

export interface Paper {
  title: string
  authors: string
  /** 本人位次 */
  author_rank: string
  /** 期刊 / 会议 */
  venue: string
  publish_date: string
  doi: string
  /** SCI / CCF-A 等 */
  indexing: string
  impact_factor: string
}

export interface Patent {
  title: string
  type: string
  number: string
  grant_date: string
  inventor_rank: string
}

export interface Award {
  name: string
  /** 国家级 / 省部级 / 校级 */
  level: string
  /** 等级 */
  grade: string
  date: string
  issuer: string
  /** 奖项描述（牛客等平台的获奖模块常见） */
  description: string
}

/** 在校经历 / 校园实践（社团、学生工作、志愿活动） */
export interface CampusExperience {
  /** 活动名称 / 在校活动 */
  name: string
  /** 担任角色（社长、部长、志愿者等） */
  role: string
  organization: string
  start_date: string
  end_date: string
  /** 活动描述 / 工作内容 */
  description: string
}

/** 证书（与技能里的证书概述互补，逐条列出） */
export interface Certificate {
  name: string
  /** 获得时间 */
  date: string
  /** 证书类型（职业资格 / 技能等级 / 培训结业等） */
  type: string
  issuer: string
}

/** 语言能力（逐条：英语 CET-6、日语 N2 等） */
export interface LanguageAbility {
  /** 语言种类 */
  language: string
  /** 读写能力 */
  reading_writing: string
  /** 听说能力 */
  listening_speaking: string
  /** 等级 / 分数（CET-6 580、雅思 6.5） */
  level: string
}

export interface Skills {
  programming_languages: string
  frameworks_tools: string
  certificates: string
  /** 如 CET-4 / CET-6 分数 */
  language_ability: string
  /** 专业技能描述 */
  skill_summary: string
  /** 兴趣爱好 / 特长 */
  hobbies: string
}

/** 敏感：国企 / 银行常要，默认不自动填充 */
export interface FamilyMember {
  relation: string
  name: string
  workplace: string
  position: string
}

/** 开放性问答：draft 不参与填充，必须用户审核为 approved */
export type OpenAnswerStatus = 'empty' | 'draft' | 'approved'

export interface OpenAnswer {
  value: string
  status: OpenAnswerStatus
  /** 起草依据：引用了模板里的哪些事实（路径或片段） */
  basis: string[]
}

/** 模板里没有的字段，用户可手工补充；不参与自动对齐，仅在页面出现同名 label 时提示 */
export interface CustomField {
  label: string
  value: string
}

export type OpenAnswerKey =
  | 'self_intro'
  | 'why_us'
  | 'career_plan'
  | 'strengths'
  | 'weaknesses'
  | 'other'

export interface OpenAnswers {
  self_intro: OpenAnswer
  why_us: OpenAnswer
  career_plan: OpenAnswer
  strengths: OpenAnswer
  weaknesses: OpenAnswer
  other: OpenAnswer
}

export interface ResumeTemplate {
  template_version: number
  updated_at: string
  profile: Profile
  educations: Education[]
  internships: Internship[]
  projects: Project[]
  campus_experiences: CampusExperience[]
  researches: Research[]
  papers: Paper[]
  patents: Patent[]
  awards: Award[]
  certificates: Certificate[]
  languages: LanguageAbility[]
  skills: Skills
  family_members: FamilyMember[]
  open_answers: OpenAnswers
  custom_fields: CustomField[]
  /** 字段路径 → 元信息（source / evidence / confidence） */
  meta: Record<string, FieldMeta>
}
