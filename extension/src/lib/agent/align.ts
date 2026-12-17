/**
 * 字段对齐引擎：把页面字段映射到内置模板路径。
 *
 * 三级兜底（方案 §4.3）：
 *   L1 精确：标签归一化后命中内置同义词表
 *   L2 模糊：编辑距离 + 关键词重合 + 控件类型兼容性打分
 *   L3 语义：未命中的字段交给 LLM（见 llmTasks.ts）
 * 另有「纠错记忆」：用户手工改过的映射按「域名 + 标签」记住，下次直接命中。
 */
import type { FieldControl, FormField } from './types.ts'
import { SECTIONS, OPEN_ANSWER_FIELDS, type SectionKey } from '../template/fields.ts'

/** 归一化：去空白、括号、标点，全角转半角，大小写统一 */
export function normalizeLabel(text: string): string {
  return text
    .replace(/[\u3000\u00a0]/g, ' ')
    .replace(/[（(【\[「『]/g, '')
    .replace(/[）)】\]」』]/g, '')
    .replace(/[：:*＊·•、,，。.／/\\|_-]/g, '')
    .replace(/\s+/g, '')
    .replace(/必填|选填|请填写|请输入|请选择|填写|输入|选择/g, '')
    .toLowerCase()
}

/** 同义词表：模板字段模式 → 页面常见写法 */
const ALIASES: Record<string, string[]> = {
  'profile.name': ['姓名', '名字', '真实姓名', '申请人姓名', '候选人姓名', '本人姓名', '中文姓名', 'name', 'fullname'],
  'profile.name_en': ['英文名', '英文姓名', '拼音姓名', 'englishname', 'pinyin'],
  'profile.gender': ['性别', 'gender', 'sex'],
  'profile.birth_date': ['出生日期', '生日', '出生年月', '出生时间', 'birthday', 'birthdate', 'dob'],
  'profile.ethnicity': ['民族', 'ethnicity'],
  'profile.political_status': ['政治面貌', '党派', 'politicalstatus'],
  'profile.native_place': ['籍贯', '生源地', '户籍所在地', '户口所在地', '籍贯所在地', 'nativeplace', 'hukou'],
  'profile.current_city': ['现居住地', '现居地', '居住地', '所在城市', '现居住城市', '当前城市', 'currentcity', '城市'],
  'profile.address': ['通讯地址', '联系地址', '家庭住址', '详细地址', '地址', 'address'],
  'profile.zip_code': ['邮编', '邮政编码', 'zipcode', 'postalcode'],
  'profile.phone': ['手机', '手机号', '手机号码', '联系电话', '电话', '联系方式', 'phone', 'mobile', 'tel'],
  'profile.email': ['邮箱', '电子邮箱', '邮件', 'email', 'e-mail', 'mail'],
  'profile.wechat': ['微信', '微信号', 'wechat', 'weixin'],
  'profile.id_card': ['身份证', '身份证号', '身份证号码', '证件号码', 'idcard', 'idnumber'],
  'profile.highest_degree': ['最高学历', '学历', '当前学历', 'degree', 'educationlevel'],
  'profile.graduation_date': ['毕业时间', '毕业日期', '预计毕业时间', 'graduationdate'],
  'profile.expected_city': ['期望城市', '期望工作地', '期望工作地点', '意向城市', '工作地点', '期望地点', 'expectedcity'],
  'profile.expected_position': ['期望岗位', '应聘岗位', '意向岗位', '申请岗位', '投递岗位', '期望职位', 'position', 'jobtitle'],
  'profile.expected_salary': ['期望薪资', '期望工资', '薪资要求', '期望待遇', 'expectedsalary', 'salary'],
  'profile.available_date': ['到岗时间', '可到岗时间', '入职时间', '最早到岗', 'availabledate', 'startdate'],
  'profile.accept_travel': ['是否接受出差', '接受出差', '能否出差', '出差意愿'],
  'profile.accept_overtime': ['是否接受加班', '接受加班', '能否加班', '加班意愿'],
  'profile.accept_relocation': ['是否接受调剂', '接受调剂', '服从调剂', '是否服从调剂'],
  'profile.marital_status': ['婚姻状况', '婚否', 'maritalstatus'],
  'profile.health': ['健康状况', '身体状况', 'health'],
  'profile.github': ['github', '代码仓库', 'git主页'],
  'profile.blog': ['个人博客', '博客', 'blog', '技术博客'],
  'profile.portfolio': ['作品集', '个人主页', '作品链接', 'portfolio', '个人网站'],

  'educations[i].school': ['学校', '学校名称', '毕业院校', '毕业学校', '院校', '就读学校', '所在学校', 'school', 'university', 'college'],
  'educations[i].college': ['学院', '院系', '所在学院', '二级学院', '系所', 'department', 'faculty'],
  'educations[i].major': ['专业', '专业名称', '所学专业', '就读专业', 'major', 'specialty'],
  'educations[i].degree': ['学历', '学习阶段', '教育阶段', '培养层次'],
  'educations[i].degree_type': ['学位', '学位类型', '所获学位', 'degree'],
  'educations[i].start_date': ['入学时间', '入学日期', '开始时间', '起始时间', '就读开始时间', 'startdate'],
  'educations[i].end_date': ['毕业时间', '结束时间', '终止时间', '就读结束时间', 'enddate', 'graduationdate'],
  'educations[i].full_time': ['是否全日制', '全日制', '学习形式', '教育形式', '是否统招'],
  'educations[i].gpa': ['gpa', '绩点', '平均学分绩点', '成绩绩点'],
  'educations[i].rank': ['排名', '成绩排名', '专业排名', '名次', 'rank'],
  'educations[i].advisor': ['导师', '指导教师', '导师姓名', 'advisor', 'supervisor'],
  'educations[i].research_area': ['研究方向', '研究领域', 'researcharea'],
  'educations[i].courses': ['核心课程', '主修课程', '专业课程', '课程'],
  'educations[i].city': ['学校所在地', '院校所在地', '所在城市'],

  'internships[i].company': ['公司', '公司名称', '实习公司', '实习单位', '单位名称', '企业名称', 'company', 'employer'],
  'internships[i].department': ['部门', '所在部门', '实习部门', 'department'],
  'internships[i].position': ['岗位', '职位', '实习岗位', '实习职位', '担任职务', 'position', 'jobtitle'],
  'internships[i].type': ['经历类型', '工作性质', '实习类型', '职位类型', '类型', 'employmenttype'],
  'internships[i].city': ['工作地点', '实习地点', '所在城市', '地点'],
  'internships[i].start_date': ['开始时间', '入职时间', '实习开始时间', '起始时间', 'startdate'],
  'internships[i].end_date': ['结束时间', '离职时间', '实习结束时间', '终止时间', 'enddate'],
  'internships[i].description': ['工作内容', '工作描述', '实习内容', '职责描述', '主要职责', '工作职责', 'description', 'duties'],
  'internships[i].achievements': ['工作成果', '业绩成果', '主要成果', '工作业绩', '成果', 'achievements'],
  'internships[i].reference': ['证明人', '证明人及电话', '推荐人', 'reference'],

  'projects[i].name': ['项目名称', '项目', '课题名称', 'projectname', 'project'],
  'projects[i].role': ['担任角色', '项目角色', '本人角色', '角色', '职责', 'role'],
  'projects[i].start_date': ['开始时间', '项目开始时间', '起始时间', 'startdate'],
  'projects[i].end_date': ['结束时间', '项目结束时间', '终止时间', 'enddate'],
  'projects[i].description': ['项目描述', '项目内容', '项目简介', '项目说明', 'description'],
  'projects[i].results': ['项目成果', '主要成果', '项目结果', '成果', 'results'],
  'projects[i].tech_stack': ['技术栈', '使用技术', '开发工具', '技术关键词', 'techstack'],
  'projects[i].url': ['项目链接', '项目地址', '项目网址', '演示地址', 'url', 'link'],

  'campus_experiences[i].name': ['活动名称', '在校活动', '实践名称', '社团名称', '经历名称', 'activityname'],
  'campus_experiences[i].role': ['担任角色', '担任职务', '角色', '职务', '本人角色', 'role'],
  'campus_experiences[i].organization': ['组织名称', '社团', '所属组织', '组织机构', '主办组织', 'organization'],
  'campus_experiences[i].start_date': ['开始时间', '起始时间', '活动开始时间', 'startdate'],
  'campus_experiences[i].end_date': ['结束时间', '终止时间', '活动结束时间', 'enddate'],
  'campus_experiences[i].description': ['活动描述', '在校活动描述', '活动内容', '实践内容', '社团经历描述', '工作内容', 'workcontent'],

  'researches[i].title': ['课题名称', '科研课题', '研究课题', '项目名称'],
  'researches[i].role': ['担任角色', '本人角色', '角色'],
  'researches[i].start_date': ['开始时间', '起始时间'],
  'researches[i].end_date': ['结束时间', '终止时间'],
  'researches[i].funding': ['资助来源', '经费来源', '基金', '资助单位'],
  'researches[i].results': ['研究成果', '科研结果', '主要成果'],

  'papers[i].title': ['论文题目', '论文名称', '文章题目', '论文标题', 'papertitle'],
  'papers[i].authors': ['作者', '作者列表', '全部作者', 'authors'],
  'papers[i].author_rank': ['本人位次', '作者位次', '排名', '第几作者', '署名位次'],
  'papers[i].venue': ['期刊', '会议', '发表期刊', '发表会议', '期刊会议名称', 'venue', 'journal', 'conference'],
  'papers[i].publish_date': ['发表时间', '发表日期', '出版时间', 'publishdate'],
  'papers[i].doi': ['doi', 'doi号'],
  'papers[i].indexing': ['收录情况', '检索类型', '收录', 'indexing', 'sci', 'ei'],
  'papers[i].impact_factor': ['影响因子', 'impactfactor', 'if'],

  'patents[i].title': ['专利名称', '专利题目', '专利'],
  'patents[i].type': ['专利类型', '类型'],
  'patents[i].number': ['专利号', '申请号', '授权号'],
  'patents[i].grant_date': ['授权时间', '授权日期', '申请时间'],
  'patents[i].inventor_rank': ['发明人位次', '发明人排名', '位次'],

  'awards[i].name': ['奖项名称', '获奖名称', '奖项', '荣誉名称', 'awardname'],
  'awards[i].level': ['奖项级别', '获奖级别', '级别', 'level'],
  'awards[i].grade': ['等级', '获奖等级', '等次', 'grade'],
  'awards[i].date': ['获奖时间', '获奖日期', '颁发时间', 'date'],
  'awards[i].issuer': ['颁发单位', '授予单位', '主办单位', 'issuer'],
  'awards[i].description': ['奖项描述', '获奖描述', '获奖说明', '奖项说明', 'awarddescription'],

  'certificates[i].name': ['证书名称', '证书', '资格证书名称', 'certificatename'],
  'certificates[i].date': ['获得时间', '发证时间', '取得时间', '证书时间', '获得日期'],
  'certificates[i].type': ['证书类型', '证书类别', '资格类型'],
  'certificates[i].issuer': ['颁发机构', '发证机构', '认证机构', '颁发单位'],

  'languages[i].language': ['语言种类', '语种', '语言', 'language'],
  'languages[i].reading_writing': ['读写能力', '读写', '阅读能力', '写作能力', 'readingwriting'],
  'languages[i].listening_speaking': ['听说能力', '听说', '口语能力', '听力能力', 'listeningspeaking'],
  'languages[i].level': ['语言等级', '等级', '分数', '考试成绩', 'cet', '雅思', '托福'],

  'skills.programming_languages': ['编程语言', '开发语言', 'programminglanguages'],
  'skills.frameworks_tools': ['框架', '开发框架', '工具', '框架与工具', '技术栈'],
  'skills.certificates': ['证书概述', '持有证书', '资格证书', '职业资格', 'certificates'],
  'skills.language_ability': ['外语能力', '英语能力', '英语等级', '外语水平', '语言水平'],
  'skills.skill_summary': ['专业技能', '技能描述', '技能特长', '个人技能', 'skills'],
  'skills.hobbies': ['兴趣爱好', '爱好', '个人爱好', '特长', '兴趣特长', 'hobbies'],

  'family_members[i].relation': ['关系', '与本人关系', '称谓', 'relation'],
  'family_members[i].name': ['姓名', '家属姓名', '成员姓名'],
  'family_members[i].workplace': ['工作单位', '单位', '就职单位'],
  'family_members[i].position': ['职务', '职位', '岗位'],
}

const OPEN_ANSWER_ALIASES: Record<string, string[]> = {
  self_intro: ['自我评价', '个人简介', '自我介绍', '个人总结', '自我描述', '简介', 'selfintroduction', 'profile'],
  why_us: ['为什么选择我们', '求职动机', '选择理由', '为什么加入', '为何选择本公司', 'whyus', 'motivation'],
  career_plan: ['职业规划', '职业发展', '未来规划', '发展规划', 'careerplan'],
  strengths: ['优点', '个人优点', '优势', '特长', 'strengths'],
  weaknesses: ['缺点', '个人缺点', '不足', 'weaknesses'],
  other: ['其他', '其他说明', '补充说明', '备注', '其他信息', 'other'],
}

/** 区块关键词：页面区块标题 → 模板区块 */
const BLOCK_KEYWORDS: Record<string, SectionKey[]> = {
  教育: ['educations'],
  学习: ['educations'],
  学历: ['educations'],
  实习: ['internships'],
  工作经历: ['internships'],
  实践: ['internships', 'campus_experiences'],
  项目: ['projects'],
  在校: ['campus_experiences'],
  校园: ['campus_experiences'],
  社团: ['campus_experiences'],
  学生工作: ['campus_experiences'],
  志愿: ['campus_experiences'],
  科研: ['researches'],
  研究: ['researches'],
  论文: ['papers'],
  专利: ['patents'],
  获奖: ['awards'],
  荣誉: ['awards'],
  奖励: ['awards'],
  证书: ['certificates'],
  资格: ['certificates'],
  语言: ['languages'],
  外语: ['languages'],
  家庭: ['family_members'],
  家属: ['family_members'],
  技能: ['skills'],
  基本: ['profile'],
  个人: ['profile'],
  联系: ['profile'],
}

export interface AliasEntry {
  pattern: string
  section: SectionKey | 'open_answers'
  fieldKey: string
  alias: string
  normalized: string
}

let aliasIndex: AliasEntry[] | null = null

function buildAliasIndex(): AliasEntry[] {
  if (aliasIndex) return aliasIndex
  const out: AliasEntry[] = []
  for (const [pattern, aliases] of Object.entries(ALIASES)) {
    const [sectionPart, fieldKey] = pattern.split('.')
    const section = sectionPart.replace('[i]', '') as SectionKey
    for (const alias of aliases) {
      out.push({ pattern, section, fieldKey, alias, normalized: normalizeLabel(alias) })
    }
  }
  for (const [key, aliases] of Object.entries(OPEN_ANSWER_ALIASES)) {
    for (const alias of aliases) {
      out.push({
        pattern: `open_answers.${key}`,
        section: 'open_answers',
        fieldKey: key,
        alias,
        normalized: normalizeLabel(alias),
      })
    }
  }
  aliasIndex = out
  return out
}

/** 供 LLM 兜底使用的候选字段清单 */
export function candidatePatterns(): Array<{ pattern: string; label: string; aliases: string[] }> {
  const out: Array<{ pattern: string; label: string; aliases: string[] }> = []
  for (const section of SECTIONS) {
    const prefix = section.shape === 'array' ? `${section.key}[i]` : section.key
    for (const field of section.fields) {
      const pattern = `${prefix}.${field.key}`
      out.push({ pattern, label: `${section.label}·${field.label}`, aliases: ALIASES[pattern] ?? [field.label] })
    }
  }
  for (const { key, label } of OPEN_ANSWER_FIELDS) {
    out.push({
      pattern: `open_answers.${key}`,
      label: `开放性问答·${label}`,
      aliases: OPEN_ANSWER_ALIASES[key] ?? [label],
    })
  }
  return out
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const prev = new Array<number>(b.length + 1)
  const cur = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j += 1) prev[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    cur[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = cur[j]
  }
  return prev[b.length]
}

function similarity(a: string, b: string): number {
  if (!a || !b) return 0
  const max = Math.max(a.length, b.length)
  return 1 - editDistance(a, b) / max
}

function keywordOverlap(a: string, b: string): number {
  if (!a || !b) return 0
  if (a.includes(b) || b.includes(a)) return 0.85
  const setA = new Set(a.split(''))
  const setB = new Set(b.split(''))
  let hit = 0
  for (const ch of setA) if (setB.has(ch)) hit += 1
  return hit / Math.max(setA.size, setB.size)
}

/** 控件类型与模板字段是否兼容 */
function typeCompatible(control: FieldControl, pattern: string): boolean {
  const isDate = /date/.test(pattern)
  if (control === 'date') return isDate
  if (isDate) return control === 'text' || control === 'select' || control === 'custom-select'
  return true
}

export interface RuleMatch {
  pattern: string
  score: number
  level: 'exact' | 'fuzzy'
  matchedAlias: string
}

/** 从页面标签推断所属区块 */
export function inferSections(field: FormField): SectionKey[] {
  const text = `${field.blockKey} ${field.section}`.trim()
  if (!text) return []
  const out: SectionKey[] = []
  for (const [keyword, sections] of Object.entries(BLOCK_KEYWORDS)) {
    if (text.includes(keyword)) out.push(...sections)
  }
  return Array.from(new Set(out))
}

/**
 * 区块标题里直接出现模板区块中文名时加分。
 * 用于同名标签消歧：例如「工作内容」同时存在于实习经历与在校经历，
 * 页面区块叫「在校经历」时就应该落到 campus_experiences 而不是 internships。
 */
function sectionLabelBonus(field: FormField, section: SectionKey): number {
  const text = `${field.blockKey} ${field.section}`.trim()
  if (!text) return 0
  const label = SECTIONS.find((s) => s.key === section)?.label
  return label && text.includes(label) ? 0.06 : 0
}

/**
 * 区块关键词加权：命中的关键词越「专一」，权重越高。
 * 「校园实践」同时命中 校园（仅校园经历）与 实践（实习 + 校园），
 * 于是校园经历权重 1 + 0.5，实习只有 0.5，同名标签不再被先到先得吃掉。
 */
function sectionKeywordBonus(field: FormField, section: SectionKey): number {
  const text = `${field.blockKey} ${field.section}`.trim()
  if (!text) return 0
  let weight = 0
  for (const [keyword, sections] of Object.entries(BLOCK_KEYWORDS)) {
    if (!text.includes(keyword)) continue
    if (sections.includes(section)) weight += 1 / sections.length
  }
  return Math.min(weight, 2) * 0.06
}

/** 区块消歧加分（关键词加权 + 字面区块名命中） */
function blockDisambigBonus(field: FormField, section: SectionKey): number {
  return sectionKeywordBonus(field, section) + sectionLabelBonus(field, section)
}

/** L1 + L2：返回最佳命中 */
export function matchByRules(field: FormField, memory?: Record<string, string>): RuleMatch | null {
  const label = normalizeLabel(field.label || field.placeholder || field.name || field.domId)
  if (!label) return null

  // 纠错记忆优先
  const remembered = memory?.[field.label]
  if (remembered) {
    return { pattern: remembered, score: 1, level: 'exact', matchedAlias: field.label }
  }

  const index = buildAliasIndex()
  const allowedSections = inferSections(field)
  /** 多段经历区块里的字段应优先落到数组字段上（同名标签如「毕业时间」有歧义） */
  const shapeBonus = (pattern: string): number => {
    const repeatable = isRepeatablePattern(pattern)
    if (field.inRepeatableBlock) return repeatable ? 0.08 : -0.12
    return repeatable ? -0.05 : 0
  }

  let best: RuleMatch | null = null
  for (const entry of index) {
    if (entry.normalized === label) {
      const sectionBonus = allowedSections.length === 0 || allowedSections.includes(entry.section as SectionKey) ? 0 : -0.15
      const score = 1 + sectionBonus + shapeBonus(entry.pattern) + blockDisambigBonus(field, entry.section as SectionKey)
      if (!best || score > best.score) {
        best = { pattern: entry.pattern, score, level: 'exact', matchedAlias: entry.alias }
      }
      continue
    }
    if (!typeCompatible(field.control, entry.pattern)) continue
    const sim = similarity(label, entry.normalized)
    const overlap = keywordOverlap(label, entry.normalized)
    // 门槛只看基础分：区块消歧加分只用于候选之间排序，不能把弱匹配抬过门槛
    //（否则「代码托管平台地址」这类本该交给 LLM 的字段会被误判成 profile.address）
    let base = sim * 0.6 + overlap * 0.4 + shapeBonus(entry.pattern)
    if (allowedSections.length > 0) {
      base += allowedSections.includes(entry.section as SectionKey) ? 0.12 : -0.2
    }
    if (base < 0.72) continue
    const score = base + blockDisambigBonus(field, entry.section as SectionKey)
    if (!best || score > best.score) {
      best = { pattern: entry.pattern, score, level: 'fuzzy', matchedAlias: entry.alias }
    }
  }

  if (!best) return null
  // 同名歧义：多个区块都有「开始时间」，优先按区块推断收敛
  return best
}

/** 把带 [i] 的模式落实成具体下标 */
export function concretizePath(pattern: string, blockIndex: number): string {
  return pattern.replace('[i]', `[${Math.max(0, blockIndex)}]`)
}

/** 判断页面区块是否属于多段经历（用于把 blockIndex 映射到模板数组下标） */
export function isRepeatablePattern(pattern: string): boolean {
  return pattern.includes('[i]')
}
