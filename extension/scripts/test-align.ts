/**
 * 对齐引擎单测（纯 Node，无需浏览器 / LLM）。
 * 覆盖：新增区块（在校经历 / 证书 / 语言能力）、同名标签消歧、敏感字段标记。
 * 运行：npm run test:align
 */
import assert from 'node:assert/strict'
import { matchByRules, normalizeLabel, candidatePatterns } from '../src/lib/agent/align.ts'
import { emptyTemplate, SECTIONS, sensitivePathPatterns } from '../src/lib/template/index.ts'
import type { FieldControl, FormField } from '../src/lib/agent/types.ts'

function field(
  label: string,
  opts: Partial<FormField> & { control?: FieldControl } = {},
): FormField {
  return {
    label,
    control: opts.control ?? 'text',
    blockKey: opts.blockKey ?? '',
    section: opts.section ?? '',
    inRepeatableBlock: opts.inRepeatableBlock ?? false,
    blockIndex: opts.blockIndex ?? 0,
  } as FormField
}

const cases: Array<{ name: string; field: FormField; expect: string }> = [  // ---- 新增区块 ----
  { name: '在校经历·活动名称', field: field('活动名称', { blockKey: '在校经历', inRepeatableBlock: true }), expect: 'campus_experiences[i].name' },
  { name: '在校经历·活动描述', field: field('活动描述', { blockKey: '在校经历', inRepeatableBlock: true }), expect: 'campus_experiences[i].description' },
  { name: '校园实践·担任职务', field: field('担任职务', { blockKey: '校园实践', inRepeatableBlock: true }), expect: 'campus_experiences[i].role' },
  { name: '证书·证书名称', field: field('证书名称', { blockKey: '证书', inRepeatableBlock: true }), expect: 'certificates[i].name' },
  { name: '证书·获得时间', field: field('获得时间', { blockKey: '证书', inRepeatableBlock: true, control: 'date' }), expect: 'certificates[i].date' },
  { name: '语言能力·语言种类', field: field('语言种类', { blockKey: '语言能力', inRepeatableBlock: true }), expect: 'languages[i].language' },
  { name: '语言能力·读写能力', field: field('读写能力', { blockKey: '语言能力', inRepeatableBlock: true }), expect: 'languages[i].reading_writing' },
  { name: '语言能力·听说能力', field: field('听说能力', { blockKey: '语言能力', inRepeatableBlock: true }), expect: 'languages[i].listening_speaking' },
  // ---- 新增字段 ----
  { name: '实习·经历类型', field: field('工作性质', { blockKey: '实习经历', inRepeatableBlock: true }), expect: 'internships[i].type' },
  { name: '获奖·奖项描述', field: field('奖项描述', { blockKey: '获奖情况', inRepeatableBlock: true }), expect: 'awards[i].description' },
  { name: '技能·兴趣爱好', field: field('兴趣爱好', { blockKey: '技能特长' }), expect: 'skills.hobbies' },
  // ---- 同名标签消歧 ----
  {
    name: '同名「工作内容」在在校经历区块应落到校园经历',
    field: field('工作内容', { blockKey: '在校经历', inRepeatableBlock: true }),
    expect: 'campus_experiences[i].description',
  },
  {
    name: '同名「工作内容」在实习经历区块应落到实习',
    field: field('工作内容', { blockKey: '实习经历', inRepeatableBlock: true }),
    expect: 'internships[i].description',
  },
  {
    name: '同名「开始时间」在教育经历区块应落到教育',
    field: field('开始时间', { blockKey: '教育经历', inRepeatableBlock: true, control: 'date' }),
    expect: 'educations[i].start_date',
  },
  // ---- 回归：原有区块不受影响 ----
  { name: '基本信息·姓名', field: field('姓名', { blockKey: '基本信息' }), expect: 'profile.name' },
  { name: '教育经历·学校', field: field('学校名称', { blockKey: '教育经历', inRepeatableBlock: true }), expect: 'educations[i].school' },
  { name: '实习经历·实习单位', field: field('实习单位', { blockKey: '实习经历', inRepeatableBlock: true }), expect: 'internships[i].company' },
  { name: '项目经历·项目名称', field: field('项目名称', { blockKey: '项目经历', inRepeatableBlock: true }), expect: 'projects[i].name' },
]

let failed = 0
for (const c of cases) {
  const m = matchByRules(c.field)
  const got = m?.pattern ?? '(未命中)'
  if (got === c.expect) {
    console.log(`  ✓ ${c.name} → ${got}`)
  } else {
    failed += 1
    console.log(`  ✗ ${c.name} → 期望 ${c.expect}，实际 ${got}`)
  }
}

// 弱匹配不得被区块加分抬过门槛：这些字段应保持「未命中」，交给 LLM 兜底
const shouldNotMatch: Array<{ name: string; field: FormField }> = [
  { name: '代码托管平台地址（应交给 LLM）', field: field('代码托管平台地址', { blockKey: '基本信息' }) },
  { name: '个人作品展示页（应交给 LLM）', field: field('个人作品展示页', { blockKey: '基本信息' }) },
]
for (const c of shouldNotMatch) {
  const m = matchByRules(c.field)
  const ok = m === null
  if (!ok) failed += 1
  console.log(`  ${ok ? '✓' : '✗'} ${c.name}${ok ? '' : ` → 误命中 ${m?.pattern}（${m?.score.toFixed(2)}）`}`)
}

// 纠错记忆优先于规则
{
  const f = field('工作内容', { blockKey: '实习经历', inRepeatableBlock: true })
  const m = matchByRules(f, { 工作内容: 'awards[i].description' })
  const ok = m?.pattern === 'awards[i].description'
  if (!ok) failed += 1
  console.log(`  ${ok ? '✓' : '✗'} 纠错记忆优先于规则`)
}

// 结构自检
const t = emptyTemplate()
for (const section of SECTIONS) {
  const container = (t as unknown as Record<string, unknown>)[section.key]
  const ok = section.shape === 'array' ? Array.isArray(container) : typeof container === 'object'
  if (!ok) failed += 1
  console.log(`  ${ok ? '✓' : '✗'} 空模板包含区块 ${section.key}（${section.shape}）`)
}
for (const key of ['campus_experiences', 'certificates', 'languages']) {
  const ok = Array.isArray((t as unknown as Record<string, unknown>)[key])
  if (!ok) failed += 1
  console.log(`  ${ok ? '✓' : '✗'} 空模板包含新增数组 ${key}`)
}

// 候选清单与敏感模式覆盖新字段
const patterns = new Set(candidatePatterns().map((p) => p.pattern))
for (const p of [
  'campus_experiences[i].name',
  'certificates[i].name',
  'languages[i].language',
  'internships[i].type',
  'awards[i].description',
  'skills.hobbies',
]) {
  const ok = patterns.has(p)
  if (!ok) failed += 1
  console.log(`  ${ok ? '✓' : '✗'} LLM 候选清单包含 ${p}`)
}
assert.ok(sensitivePathPatterns().includes('profile.id_card'), '身份证应标记为敏感')
console.log('  ✓ 敏感字段模式仍包含 profile.id_card')
console.log(`  ✓ 归一化：${normalizeLabel(' 姓名（必填） ')}`)

if (failed > 0) {
  console.error(`\n对齐单测失败：${failed} 项`)
  process.exit(1)
}
console.log('\n对齐单测通过')
