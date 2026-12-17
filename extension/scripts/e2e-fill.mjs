/**
 * 端到端测试：在真实 Edge 里跑完整的 LangGraph 填表链路。
 *
 *   扫描 → 规则对齐 → LLM 兜底对齐 → 开放性问答起草 → 人工审核（静态中断）
 *        → 填充 → 回读校验 →（失败则修复重试）→ 报告
 *
 * 用法：npm run build && npm run test:e2e
 */
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const dist = resolve(process.cwd(), 'dist')
const formHtml = await readFile(resolve(process.cwd(), 'scripts/test-form.html'), 'utf8')

/* ------------------------------ 本地表单服务 ------------------------------ */
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(formHtml)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const formUrl = `http://127.0.0.1:${port}/apply`

/* ------------------------------ 模板种子 ------------------------------ */
const seedTemplate = {
  template_version: 1,
  profile: {
    name: '王梓亦',
    email: '1257690997@qq.com',
    phone: '13800000000',
    gender: '男',
    birth_date: '2002-05-01',
    political_status: '共青团员',
    highest_degree: '硕士研究生',
    id_card: '420100200205010000',
    github: 'https://github.com/Xjorker',
    accept_overtime: '是',
  },
  educations: [
    { school: '武汉大学', major: '计算机技术', degree: '硕士研究生', start_date: '2025-09', end_date: '2027-06' },
    { school: '西南交通大学', major: '人工智能', degree: '本科', start_date: '2020-09', end_date: '2024-06' },
  ],
  internships: [
    {
      company: '腾讯音乐',
      position: '算法实习生',
      description: '负责音乐助手成分识别模型的评测与优化。',
      start_date: '2026-06',
      end_date: '2026-09',
    },
  ],
  open_answers: {},
  meta: {},
}

let success = false
const ctx = await chromium.launchPersistentContext('', {
  channel: 'msedge',
  headless: false,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
})

try {
  let [sw] = ctx.serviceWorkers()
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20_000 })
  const id = new URL(sw.url()).host
  console.log(`扩展已加载：${id}`)

  // 表单页
  const form = await ctx.newPage()
  await form.goto(formUrl)
  await form.waitForSelector('#name')

  // Side Panel 页面（同一窗口里作为扩展页打开）
  const panel = await ctx.newPage()
  const problems = []
  panel.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  panel.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`)
    if (m.text().includes('[resume-filler]')) console.log(`[agent ] ${m.text().slice(0, 300)}`)
  })
  await panel.goto(`chrome-extension://${id}/src/sidepanel/index.html`)
  await panel.waitForSelector('h1')

  // 写入模板种子
  await panel.evaluate(async (tpl) => {
    await chrome.storage.local.set({ resumeTemplate: tpl })
  }, seedTemplate)

  // 找到表单页的 tabId
  const tabId = await panel.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({})
    const hit = tabs.find((t) => t.url === url)
    return hit?.id ?? null
  }, formUrl)
  if (!tabId) throw new Error('找不到表单标签页')
  console.log(`表单 tabId = ${tabId}`)

  // ① 真实 UI 路径：点「扫描当前页面」，图跑到人工审核点停下
  await panel.locator('.tabs button', { hasText: '填表' }).click()
  await panel.getByRole('button', { name: '扫描当前页面' }).click()
  await panel.waitForSelector('.plan-item', { timeout: 240_000 })
  // 等图跑到人工审核点（「执行填充」按钮重新可用）再读状态，避免抢跑
  await panel.waitForFunction(
    () => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('执行填充'))
      return Boolean(btn) && !btn.disabled
    },
    { timeout: 240_000 },
  )

  const started = await panel.evaluate(async (tab) => {
    const snapshot = await window.__agentDebug.getFillState(
      (await chrome.storage.local.get('agentThread')).agentThread.threadId,
      tab,
    )
    const values = snapshot.values
    return {
      threadId: (await chrome.storage.local.get('agentThread')).agentThread.threadId,
      phase: values.phase,
      fields: values.fields.length,
      plan: values.plan.map((p) => ({
        label: p.fieldLabel,
        path: p.path,
        level: p.level,
        value: p.value.slice(0, 40),
        sensitive: p.sensitive,
        needsConfirm: p.needsConfirm,
        missing: p.missing,
        openAnswer: p.openAnswer,
      })),
      log: values.log,
    }
  }, tabId)

  console.log(`\n[scan ] 字段 ${started.fields} 个，phase=${started.phase}`)
  console.log(`[plan ] 对齐 ${started.plan.length} 项：`)
  for (const p of started.plan) {
    console.log(
      `   ${p.label.padEnd(14)} → ${p.path || '(未对齐)'} [${p.level}]${p.sensitive ? ' 敏感' : ''}${
        p.missing ? ' 模板空' : ''
      }${p.needsConfirm ? ' 需确认' : ''} = ${p.value}`,
    )
  }

  const byLabel = (label) => started.plan.find((p) => p.label.includes(label))
  const checks = []
  checks.push(['姓名对齐', byLabel('姓名')?.path === 'profile.name'])
  checks.push(['邮箱对齐', byLabel('邮箱')?.path === 'profile.email'])
  checks.push(['性别对齐', byLabel('性别')?.path === 'profile.gender'])
  checks.push(['政治面貌对齐', byLabel('政治面貌')?.path === 'profile.political_status'])
  checks.push(['教育经历#1 学校', started.plan.some((p) => p.path === 'educations[0].school')])
  checks.push(['教育经历#2 学校', started.plan.some((p) => p.path === 'educations[1].school')])
  checks.push(['实习单位对齐', started.plan.some((p) => p.path === 'internships[0].company')])
  checks.push(['身份证标为敏感', byLabel('身份证')?.sensitive === true])
  checks.push(['LLM 兜底命中代码托管平台', byLabel('代码托管')?.path === 'profile.github'])

  // ② 人工审核：点「全选可填项」（敏感字段不会被勾选），再点「执行填充」
  await panel.getByRole('button', { name: '全选可填项' }).click()
  await panel.getByRole('button', { name: /执行填充/ }).click()
  await panel.waitForSelector('h2:has-text("执行报告")', { timeout: 240_000 })

  const resumed = await panel.evaluate(async (tab) => {
    const ref = (await chrome.storage.local.get('agentThread')).agentThread
    const snapshot = await window.__agentDebug.getFillState(ref.threadId, tab)
    return {
      report: snapshot.values.report,
      outcomes: snapshot.values.outcomes,
      log: snapshot.values.log,
      phase: snapshot.values.phase,
    }
  }, tabId)

  console.log(`\n[fill ] ${resumed.log.slice(-4).join(' | ')}`)
  console.log(`[report] ${JSON.stringify(resumed.report)}`)
  if (resumed.outcomes.some((o) => !o.ok)) {
    console.log('[fail ]')
    for (const o of resumed.outcomes.filter((x) => !x.ok)) {
      const item = started.plan.find((p) => p.fieldId === o.fieldId)
      console.log(`   ${item?.fieldLabel ?? o.fieldId}：${o.reason}（期望 ${o.expected.slice(0, 30)}，实际 ${o.actual.slice(0, 30)}）`)
    }
  }

  // ③ 回到页面上核对真实写入结果
  const actual = await form.evaluate(() => ({
    name: document.querySelector('#name').value,
    email: document.querySelector('#email').value,
    phone: document.querySelector('#phone').value,
    gender: document.querySelector('input[name=gender]:checked')?.value ?? '',
    birth: document.querySelector('#birth').value,
    political: document.querySelector('#political').selectedOptions[0]?.textContent ?? '',
    degree: document.querySelector('#degree').selectedOptions[0]?.textContent ?? '',
    idcard: document.querySelector('#idcard').value,
    codehost: document.querySelector('#codehost').value,
    edu1School: document.querySelector('#edu1-school').value,
    edu1Major: document.querySelector('#edu1-major').value,
    edu1Start: document.querySelector('#edu1-start').value,
    edu1End: document.querySelector('#edu1-end').value,
    edu2School: document.querySelector('#edu2-school').value,
    intern1Company: document.querySelector('#intern1-company').value,
    intern1Position: document.querySelector('#intern1-position').value,
    selfintro: document.querySelector('#selfintro').value.slice(0, 60),
  }))
  console.log('\n[page ] 实际写入：')
  for (const [k, v] of Object.entries(actual)) console.log(`   ${k.padEnd(16)} = ${v}`)

  checks.push(['姓名已填', actual.name === '王梓亦'])
  checks.push(['邮箱已填', actual.email === '1257690997@qq.com'])
  checks.push(['性别单选已选', actual.gender === 'male'])
  checks.push(['日期格式化为 YYYY-MM-DD', actual.birth === '2002-05-01'])
  checks.push(['下拉按文本匹配', actual.political === '共青团员' && actual.degree === '硕士研究生'])
  checks.push(['教育#1 已填', actual.edu1School === '武汉大学' && actual.edu1Major === '计算机技术'])
  checks.push(['教育#2 已填', actual.edu2School === '西南交通大学'])
  checks.push(['月份控件 YYYY-MM', actual.edu1Start === '2025-09' && actual.edu1End === '2027-06'])
  checks.push(['实习已填', actual.intern1Company === '腾讯音乐'])
  checks.push(['敏感字段默认不填', actual.idcard === ''])
  checks.push(['LLM 兜底字段已填', actual.codehost.includes('github.com')])
  checks.push(['开放性问答草稿经审核后填入', actual.selfintro.length > 20])
  checks.push(['回读校验无失败', (resumed.report?.failed ?? 1) === 0])

  console.log('\n[check]')
  for (const [name, ok] of checks) console.log(`   ${ok ? '✓' : '✗'} ${name}`)

  if (problems.length > 0) {
    console.log('\n[problems]')
    for (const p of problems.slice(0, 8)) console.log(`   ${p}`)
  }
  success = checks.every(([, ok]) => ok) && problems.length === 0
} catch (err) {
  console.log(`e2e 异常：${err.stack ?? err.message}`)
} finally {
  await ctx.close()
  server.close()
}

console.log(success ? '\n端到端测试通过' : '\n端到端测试失败')
process.exit(success ? 0 : 1)
