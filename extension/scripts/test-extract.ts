/**
 * M1 自测：文本抽取 + 内置模板路径工具。
 *
 * 用法：
 *   npm run test:extract                      # 只跑纯函数与模板单测
 *   npm run test:extract -- <简历.pdf> [简历.docx]   # 追加真实文件抽取
 *
 * Node 里 pdfjs 必须用 legacy 构建（现代构建依赖 Promise.try），因此这里显式注入。
 */
import { readFile } from 'node:fs/promises'
import { extractResumeText } from '../src/lib/resume/extract.ts'
import { buildPageText, countChars, normalizeExtractedText } from '../src/lib/resume/pdfText.ts'
import {
  createEmptyItem,
  emptyTemplate,
  getLeafString,
  isSensitivePath,
  listLeafEntries,
  normalizeTemplate,
  pathLabel,
  setLeafString,
} from '../src/lib/template/index.ts'

let failed = 0
function check(name: string, cond: boolean, detail = ''): void {
  console.log(`${cond ? '  ok ' : ' FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!cond) failed += 1
}

// ── 1. PDF 文本项 → 行重建 ────────────────────────────────────────────────
console.log('[pdfText]')
const pageText = buildPageText([
  { str: '王梓亦', transform: [1, 0, 0, 12, 100, 700], width: 36 },
  { str: '电话：18186128736', transform: [1, 0, 0, 12, 150, 700], width: 100 },
  { str: '邮箱：1257690997@', transform: [1, 0, 0, 12, 300, 700], width: 110 },
  { str: 'qq.com', transform: [1, 0, 0, 12, 411, 700], width: 40 },
  { str: '武汉大学', transform: [1, 0, 0, 12, 100, 680], width: 48, hasEOL: true },
])
check('同一行不拆词', pageText.split('\n')[0] === '王梓亦 电话：18186128736 邮箱：1257690997@qq.com', pageText.split('\n')[0])
check('y 变化产生换行', pageText.split('\n').length === 2, JSON.stringify(pageText))

const normalized = normalizeExtractedText('王 梓 亦\r\n\r\n\r\n邮箱：a@ b.com  ')
check('去中文间空格 + 折叠空行 + 修复被拆开的邮箱', normalized === '王梓亦\n\n邮箱：a@b.com', JSON.stringify(normalized))
check('字符计数忽略空白', countChars(' a b\nc ') === 3)

// ── 2. 模板路径工具 ───────────────────────────────────────────────────────
console.log('[template]')
const tpl = emptyTemplate()
check('空模板无内容', listLeafEntries(tpl).length === 0)

tpl.profile.name = '王梓亦'
tpl.profile.id_card = '4201'
const edu = createEmptyItem('educations')
Object.assign(edu, {
  school: '武汉大学',
  major: '计算机技术',
  degree: '硕士研究生',
  degree_type: '硕士',
  start_date: '2025-09',
  end_date: '2027-06',
  full_time: '是',
  advisor: '王胜',
  city: '武汉',
})
tpl.educations.push(edu as unknown as (typeof tpl.educations)[number])
check('读取单例字段', getLeafString(tpl, 'profile.name') === '王梓亦')
check('读取数组字段', getLeafString(tpl, 'educations[0].school') === '武汉大学')
check('越界返回 undefined', getLeafString(tpl, 'educations[3].school') === undefined)
check('写入已有字段', setLeafString(tpl, 'profile.phone', '18186128736') && getLeafString(tpl, 'profile.phone') === '18186128736')
check('写入不存在路径失败', setLeafString(tpl, 'educations[2].school', 'x') === false)
check('敏感字段识别', isSensitivePath('profile.id_card') && isSensitivePath('family_members[0].name'))
check('非敏感字段', !isSensitivePath('profile.name') && !isSensitivePath('educations[1].school'))
check('路径中文名', pathLabel('educations[0].school') === '教育经历#1 · 学校名称', pathLabel('educations[0].school'))

tpl.open_answers.self_intro.value = '草稿内容'
tpl.open_answers.self_intro.status = 'draft'
const entries = listLeafEntries(tpl)
const intro = entries.find((e) => e.path === 'open_answers.self_intro')
check('草稿标记为需审核', Boolean(intro?.needsApproval))
tpl.open_answers.self_intro.status = 'approved'
check('审核后不再标记', listLeafEntries(tpl).find((e) => e.path === 'open_answers.self_intro')?.needsApproval === false)

// 规范化：脏数据不抛错
const dirty = normalizeTemplate({
  template_version: 99,
  profile: { name: '张三', phone: 13800000000, bogus: 'x' },
  educations: [{ school: '某大学' }, 'not-an-object'],
  open_answers: { self_intro: { value: 'hi', status: 'weird' } },
  meta: { 'profile.name': { source: 'user' }, bad: 'x' },
})
check('脏数据不抛错且补齐字段', dirty.profile.name === '张三' && dirty.profile.phone === '13800000000' && dirty.profile.email === '')
check('数组项过滤非对象', dirty.educations.length === 1 && dirty.educations[0].school === '某大学')
check('非法状态回落 empty', dirty.open_answers.self_intro.status === 'empty')
check('meta 保留合法项', dirty.meta['profile.name']?.source === 'user' && !('bad' in dirty.meta))

// ── 3. 真实文件抽取 ───────────────────────────────────────────────────────
const files = process.argv.slice(2)
if (files.length > 0) {
  console.log('[extract]')
  const legacyPath = 'pdfjs-dist/legacy/build/pdf.mjs'
  const legacy = await import(legacyPath)
  // Node 版 mammoth 只认 path / buffer，这里做一层适配（扩展内走浏览器版，直接用 arrayBuffer）
  const mammothPath = 'mammoth'
  const mammothNode = (await import(mammothPath)) as {
    extractRawText(input: { buffer: Buffer }): Promise<{
      value: string
      messages?: Array<{ type: string; message: string }>
    }>
  }
  const mammothAdapter = {
    extractRawText: (input: { arrayBuffer: ArrayBuffer }) =>
      mammothNode.extractRawText({ buffer: Buffer.from(input.arrayBuffer) }),
  }
  for (const file of files) {
    const buf = await readFile(file)
    const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    const started = Date.now()
    try {
      const result = await extractResumeText(
        { data, name: file },
        { pdfjs: legacy, mammoth: mammothAdapter },
      )
      console.log(
        `  ${file}\n    kind=${result.kind} pages=${result.pageCount ?? '-'} chars=${result.charCount} ` +
          `scan=${result.suspiciousScan} ${Date.now() - started}ms`,
      )
      for (const w of result.warnings) console.log(`    warn: ${w}`)
      console.log(`    head: ${result.text.slice(0, 120).replace(/\n/g, ' ⏎ ')}`)
      check('抽取到文字', result.charCount > 0)
      check('邮箱未被拆开', !/@\s+qq\.com/.test(result.text))
    } catch (err) {
      check(`抽取 ${file}`, false, err instanceof Error ? err.message : String(err))
    }
  }
} else {
  console.log('[extract] 未传入文件路径，跳过真实文件抽取（npm run test:extract -- 简历.pdf）')
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
