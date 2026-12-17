/**
 * 内置模板的字段清单（方案 §3.1）。
 *
 * 这是「固定模板」的唯一事实来源：解析 prompt、对齐同义词表、校对界面都从这里取字段。
 * 字段路径写法：对象字段 `profile.name`，数组元素字段 `educations[i].school`。
 * 同义词（aliases）属于 M3 对齐资产，届时在 matcher 里集中维护，这里只放中文名与敏感标记。
 */
import type { OpenAnswerKey } from './types.ts'

export type SectionKey =
  | 'profile'
  | 'educations'
  | 'internships'
  | 'projects'
  | 'campus_experiences'
  | 'researches'
  | 'papers'
  | 'patents'
  | 'awards'
  | 'certificates'
  | 'languages'
  | 'skills'
  | 'family_members'
  | 'open_answers'
  | 'custom_fields'

export type FieldKind = 'text' | 'longtext' | 'date' | 'choice'

export interface FieldDef {
  /** 字段名（不含区块前缀） */
  key: string
  /** 中文名，用于校对界面与解析 prompt */
  label: string
  kind?: FieldKind
  /** 敏感字段：默认不自动填充，预览里需用户点一下才填 */
  sensitive?: boolean
  /** 填充时必须用户确认（敏感字段的另一种表达，供对齐阶段直接复用） */
  requiresConfirm?: boolean
}

export interface SectionDef {
  key: SectionKey
  label: string
  /** object：单例对象；array：多段经历 */
  shape: 'object' | 'array'
  fields: FieldDef[]
  /** 整块敏感（如家庭成员） */
  sensitive?: boolean
}

const f = (key: string, label: string, extra: Partial<FieldDef> = {}): FieldDef => ({
  key,
  label,
  kind: 'text',
  ...extra,
})

export const SECTIONS: SectionDef[] = [
  {
    key: 'profile',
    label: '基本信息',
    shape: 'object',
    fields: [
      f('name', '姓名'),
      f('name_en', '英文名'),
      f('gender', '性别', { kind: 'choice' }),
      f('birth_date', '出生日期', { kind: 'date' }),
      f('ethnicity', '民族'),
      f('political_status', '政治面貌', { kind: 'choice' }),
      f('native_place', '籍贯/生源地'),
      f('current_city', '现居住城市'),
      f('address', '通讯地址'),
      f('zip_code', '邮编'),
      f('phone', '手机号'),
      f('email', '邮箱'),
      f('wechat', '微信号'),
      f('id_card', '身份证号', { sensitive: true, requiresConfirm: true }),
      f('highest_degree', '最高学历', { kind: 'choice' }),
      f('graduation_date', '毕业时间', { kind: 'date' }),
      f('expected_city', '期望工作城市'),
      f('expected_position', '期望岗位'),
      f('expected_salary', '期望薪资', { sensitive: true, requiresConfirm: true }),
      f('available_date', '到岗时间', { kind: 'date' }),
      f('accept_travel', '是否接受出差', { kind: 'choice', sensitive: true, requiresConfirm: true }),
      f('accept_overtime', '是否接受加班', { kind: 'choice', sensitive: true, requiresConfirm: true }),
      f('accept_relocation', '是否接受调剂', { kind: 'choice', sensitive: true, requiresConfirm: true }),
      f('marital_status', '婚姻状况', { kind: 'choice' }),
      f('health', '健康状况'),
      f('github', 'GitHub'),
      f('blog', '个人博客'),
      f('portfolio', '作品集链接'),
    ],
  },
  {
    key: 'educations',
    label: '教育经历',
    shape: 'array',
    fields: [
      f('school', '学校名称'),
      f('college', '院系/学院'),
      f('major', '专业名称'),
      f('degree', '学历', { kind: 'choice' }),
      f('degree_type', '学位', { kind: 'choice' }),
      f('start_date', '入学时间', { kind: 'date' }),
      f('end_date', '毕业时间', { kind: 'date' }),
      f('full_time', '是否全日制', { kind: 'choice' }),
      f('gpa', 'GPA/绩点'),
      f('rank', '成绩排名'),
      f('advisor', '导师'),
      f('research_area', '研究方向'),
      f('courses', '核心课程', { kind: 'longtext' }),
      f('city', '所在城市'),
    ],
  },
  {
    key: 'internships',
    label: '实习经历',
    shape: 'array',
    fields: [
      f('company', '实习公司/单位名称'),
      f('department', '部门'),
      f('position', '实习岗位'),
      f('type', '经历类型', { kind: 'choice' }),
      f('city', '所在城市'),
      f('start_date', '开始时间', { kind: 'date' }),
      f('end_date', '结束时间', { kind: 'date' }),
      f('description', '工作内容', { kind: 'longtext' }),
      f('achievements', '业绩成果', { kind: 'longtext' }),
      f('reference', '证明人及电话', { sensitive: true, requiresConfirm: true }),
    ],
  },
  {
    key: 'projects',
    label: '项目经历',
    shape: 'array',
    fields: [
      f('name', '项目名称'),
      f('role', '担任角色'),
      f('start_date', '开始时间', { kind: 'date' }),
      f('end_date', '结束时间', { kind: 'date' }),
      f('description', '项目描述', { kind: 'longtext' }),
      f('results', '主要成果', { kind: 'longtext' }),
      f('tech_stack', '技术栈'),
      f('url', '项目链接'),
    ],
  },
  {
    key: 'campus_experiences',
    label: '在校经历',
    shape: 'array',
    fields: [
      f('name', '活动名称'),
      f('role', '担任角色'),
      f('organization', '组织/社团名称'),
      f('start_date', '开始时间', { kind: 'date' }),
      f('end_date', '结束时间', { kind: 'date' }),
      f('description', '活动描述/工作内容', { kind: 'longtext' }),
    ],
  },
  {
    key: 'researches',
    label: '科研经历',
    shape: 'array',
    fields: [
      f('title', '课题名称'),
      f('role', '担任角色'),
      f('start_date', '开始时间', { kind: 'date' }),
      f('end_date', '结束时间', { kind: 'date' }),
      f('funding', '资助来源'),
      f('results', '研究成果', { kind: 'longtext' }),
    ],
  },
  {
    key: 'papers',
    label: '论文',
    shape: 'array',
    fields: [
      f('title', '论文题目'),
      f('authors', '作者列表'),
      f('author_rank', '本人位次'),
      f('venue', '期刊/会议'),
      f('publish_date', '发表时间', { kind: 'date' }),
      f('doi', 'DOI'),
      f('indexing', '收录情况'),
      f('impact_factor', '影响因子'),
    ],
  },
  {
    key: 'patents',
    label: '专利',
    shape: 'array',
    fields: [
      f('title', '专利名称'),
      f('type', '专利类型'),
      f('number', '专利号'),
      f('grant_date', '授权时间', { kind: 'date' }),
      f('inventor_rank', '发明人位次'),
    ],
  },
  {
    key: 'awards',
    label: '获奖',
    shape: 'array',
    fields: [
      f('name', '奖项名称'),
      f('level', '奖项级别'),
      f('grade', '等级'),
      f('date', '获奖时间', { kind: 'date' }),
      f('issuer', '颁发单位'),
      f('description', '奖项描述', { kind: 'longtext' }),
    ],
  },
  {
    key: 'certificates',
    label: '证书',
    shape: 'array',
    fields: [
      f('name', '证书名称'),
      f('date', '获得时间', { kind: 'date' }),
      f('type', '证书类型'),
      f('issuer', '颁发机构'),
    ],
  },
  {
    key: 'languages',
    label: '语言能力',
    shape: 'array',
    fields: [
      f('language', '语言种类'),
      f('reading_writing', '读写能力', { kind: 'choice' }),
      f('listening_speaking', '听说能力', { kind: 'choice' }),
      f('level', '等级/分数'),
    ],
  },
  {
    key: 'skills',
    label: '技能',
    shape: 'object',
    fields: [
      f('programming_languages', '编程语言'),
      f('frameworks_tools', '框架与工具'),
      f('certificates', '证书概述'),
      f('language_ability', '外语能力概述'),
      f('skill_summary', '专业技能描述', { kind: 'longtext' }),
      f('hobbies', '兴趣爱好/特长', { kind: 'longtext' }),
    ],
  },
  {
    key: 'family_members',
    label: '家庭成员',
    shape: 'array',
    sensitive: true,
    fields: [
      f('relation', '关系'),
      f('name', '姓名', { sensitive: true, requiresConfirm: true }),
      f('workplace', '工作单位', { sensitive: true, requiresConfirm: true }),
      f('position', '职务', { sensitive: true, requiresConfirm: true }),
    ],
  },
]

/** 开放性问答字段（值带 draft/approved 状态，见 types.ts 的 OpenAnswer） */
export const OPEN_ANSWER_FIELDS: Array<{ key: OpenAnswerKey; label: string }> = [
  { key: 'self_intro', label: '自我评价/个人简介' },
  { key: 'why_us', label: '求职动机/为什么选择我们' },
  { key: 'career_plan', label: '职业规划' },
  { key: 'strengths', label: '优点' },
  { key: 'weaknesses', label: '缺点' },
  { key: 'other', label: '其他补充' },
]

export const CUSTOM_FIELD_LABEL = '自定义补充'

export function getSection(key: SectionKey): SectionDef | undefined {
  return SECTIONS.find((s) => s.key === key)
}

export function getFieldDef(sectionKey: SectionKey, fieldKey: string): FieldDef | undefined {
  return getSection(sectionKey)?.fields.find((x) => x.key === fieldKey)
}

/** 区块中文名（校对界面分组标题用） */
export function sectionLabel(key: SectionKey): string {
  if (key === 'open_answers') return '开放性问答'
  if (key === 'custom_fields') return CUSTOM_FIELD_LABEL
  return getSection(key)?.label ?? key
}

/** 敏感字段路径集合（数组区块用 `[i]` 通配），供对齐/填充阶段判断是否需要用户确认 */
export function sensitivePathPatterns(): string[] {
  const out: string[] = []
  for (const section of SECTIONS) {
    const prefix = section.shape === 'array' ? `${section.key}[i]` : section.key
    if (section.sensitive) {
      for (const field of section.fields) out.push(`${prefix}.${field.key}`)
      continue
    }
    for (const field of section.fields) {
      if (field.sensitive || field.requiresConfirm) out.push(`${prefix}.${field.key}`)
    }
  }
  return out
}
