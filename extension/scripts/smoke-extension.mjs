/**
 * 扩展冒烟测试：用本机 Edge 加载 dist，验证三个入口可打开、LLM 通道连通，
 * 并在真实扩展环境里跑一遍「上传简历 → 抽取文本 → 存 IndexedDB → 刷新后仍在」。
 *
 * 用法：npm run build && npm run test:smoke -- [简历.pdf|简历.docx]
 * 说明：优先使用 --headless=new（不弹窗）；若扩展未被加载会回退到有界面模式。
 */
import { chromium } from 'playwright-core'
import { resolve } from 'node:path'

const dist = resolve(process.cwd(), 'dist')
const resumeFile = process.argv[2] || process.env.RESUME_FILE || ''

async function launch(headlessArgs) {
  return chromium.launchPersistentContext('', {
    channel: 'msedge',
    headless: false,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, ...headlessArgs],
  })
}

async function run(ctx) {
  let [sw] = ctx.serviceWorkers()
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20_000 })
  const id = new URL(sw.url()).host
  console.log(`扩展已加载，ID = ${id}`)

  // ① Options 页：LLM 通道 + 测试连接
  const options = await ctx.newPage()
  await options.goto(`chrome-extension://${id}/src/options/index.html`)
  await options.waitForSelector('h1')
  console.log(`[options ] 标题 = ${await options.locator('h1').innerText()}`)
  await options.getByRole('button', { name: '测试连接' }).click()
  await options.waitForSelector('.ok, .err', { timeout: 90_000 })
  const testText = (await options.locator('.ok, .err').first().innerText()).trim()
  const llmOk = (await options.locator('.ok').count()) > 0
  console.log(`[options ] 测试连接 = ${testText}`)

  // ② Side Panel 页
  const panel = await ctx.newPage()
  const problems = []
  panel.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`))
  panel.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console: ${msg.text()}`)
  })
  await panel.goto(`chrome-extension://${id}/src/sidepanel/index.html`)
  await panel.waitForSelector('h1')
  console.log(`[sidepanel] 标题 = ${await panel.locator('h1').innerText()}`)

  // ③ 上传简历 → 抽取 → 保存
  let uploadOk = true
  if (resumeFile) {
    const before = await panel.locator('.doc').count()
    await panel.locator('input[type=file]').setInputFiles(resumeFile)
    await panel.waitForSelector('.ok, .err', { timeout: 120_000 })
    const errCount = await panel.locator('.err').count()
    if (errCount > 0) {
      uploadOk = false
      console.log(`[resume  ] 上传失败 = ${(await panel.locator('.err').first().innerText()).trim()}`)
    } else {
      const notice = (await panel.locator('.ok').first().innerText()).trim()
      const preview = (await panel.locator('pre.preview').innerText()).trim()
      console.log(`[resume  ] ${notice}；预览 ${preview.length} 字符`)
      console.log(`[resume  ] 预览开头 = ${preview.slice(0, 60).replace(/\n/g, ' ⏎ ')}`)
      if (preview.length < 200) {
        uploadOk = false
        console.log('[resume  ] 抽取文本过少')
      }
      if (before > 0) console.log('[resume  ] 覆盖了原有简历')

      // 刷新后仍在（IndexedDB 持久化）
      await panel.reload()
      await panel.waitForSelector('.doc', { timeout: 30_000 })
      const afterReload = (await panel.locator('pre.preview').innerText()).trim()
      console.log(`[resume  ] 刷新后仍可回看 = ${afterReload.length} 字符`)
      if (afterReload.length < 200) uploadOk = false

      // 查看原文（blob URL 新标签页）
      try {
        const [popup] = await Promise.all([
          ctx.waitForEvent('page', { timeout: 15_000 }),
          panel.getByRole('button', { name: '查看原文' }).click(),
        ])
        console.log(`[resume  ] 查看原文 → ${popup.url().slice(0, 40)}`)
        await popup.close()
      } catch (err) {
        console.log(`[resume  ] 查看原文未打开新标签页（${err.message.split('\n')[0]}）`)
      }

    }
  } else {
    console.log('[resume  ] 未传入简历文件，跳过上传链路（npm run test:smoke -- 简历.pdf）')
  }

  await panel.locator('.tabs button', { hasText: '填表' }).click()
  console.log(`[sidepanel] 切到填表页签 = ${await panel.locator('h2').first().innerText()}`)

  // ④ M2：把抽取文本解析为内置模板（需要真实 LLM，较慢）
  if (resumeFile) {
    try {
      await panel.locator('.tabs button', { hasText: '模板' }).click()
      await panel.getByRole('button', { name: '用简历解析' }).click()
      await panel.waitForSelector('.ok, .err', { timeout: 240_000 })
      const errCount = await panel.locator('.err').count()
      if (errCount > 0) {
        uploadOk = false
        console.log(`[parse   ] 解析失败 = ${(await panel.locator('.err').first().innerText()).trim()}`)
      } else {
        const notice = (await panel.locator('.ok').first().innerText()).trim()
        await panel.getByRole('button', { name: '保存模板' }).click()
        await panel.waitForTimeout(500)
        const filled = await panel.evaluate(async () => {
          const raw = await chrome.storage.local.get('resumeTemplate')
          const tpl = raw.resumeTemplate
          const count = (obj) =>
            Object.values(obj ?? {}).filter((v) => typeof v === 'string' && v.trim()).length
          return {
            name: tpl?.profile?.name ?? '',
            school: tpl?.educations?.[0]?.school ?? '',
            eduCount: (tpl?.educations ?? []).length,
            internCount: (tpl?.internships ?? []).length,
            profileFilled: count(tpl?.profile),
            metaCount: Object.keys(tpl?.meta ?? {}).length,
          }
        })
        console.log(`[parse   ] ${notice}`)
        console.log(`[parse   ] 姓名=${filled.name} 学校=${filled.school} 教育${filled.eduCount}段 实习${filled.internCount}段 基本信息${filled.profileFilled}项 证据${filled.metaCount}条`)
        if (!filled.name || !filled.school) {
          uploadOk = false
          console.log('[parse   ] 关键字段缺失')
        }
      }
      await panel.getByRole('button', { name: '保存模板' }).click()
      await panel.waitForSelector('.ok', { timeout: 15_000 })
      await panel.locator('.tabs button', { hasText: '简历' }).click()
      // 删除（两步确认）后应回到未上传状态
      await panel.getByRole('button', { name: '删除' }).click()
      await panel.getByRole('button', { name: '再点一次确认删除' }).click()
      await panel.waitForSelector('.ok', { timeout: 15_000 })
      console.log(`[resume  ] 删除后文档数 = ${await panel.locator('.doc').count()}`)
      if ((await panel.locator('.doc').count()) !== 0) uploadOk = false
      await panel.locator('.tabs button', { hasText: '填表' }).click()
    } catch (err) {
      uploadOk = false
      console.log(`[parse   ] 解析链路异常：${err.message.split('\n')[0]}`)
    }
  }

  // ④ LangGraph 可行性自检（interrupt + IndexedDB checkpointer 跨实例恢复）
  let agentOk = true
  try {
    const selfTest = await panel.evaluate(async () => {
      if (!window.__agentSelfTest) return { ok: false, detail: [], error: '未暴露 __agentSelfTest' }
      return window.__agentSelfTest()
    })
    for (const line of selfTest.detail ?? []) console.log(`[langgraph] ${line}`)
    if (selfTest.ok) {
      console.log('[langgraph] 自检通过')
    } else {
      agentOk = false
      console.log(`[langgraph] 自检失败：${selfTest.error}`)
    }
  } catch (err) {
    agentOk = false
    console.log(`[langgraph] 自检异常：${err.message.split('\n')[0]}`)
  }

  // ④ Service Worker 消息通路（从页面侧发消息，SW 不能给自己发）
  const pong = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'PING' }))
  console.log(`[sw      ] PING -> ${JSON.stringify(pong)}`)

  if (problems.length > 0) {
    console.log('[problems]')
    for (const p of problems.slice(0, 10)) console.log(`  ${p}`)
  } else {
    console.log('[problems] 无控制台错误')
  }

  await ctx.close()
  return llmOk && uploadOk && agentOk && problems.length === 0
}

let success = false
try {
  const ctx = await launch(['--headless=new'])
  success = await run(ctx)
} catch (err) {
  console.log(`无界面模式失败（${err.message.split('\n')[0]}），回退到有界面模式…`)
  const ctx = await launch([])
  success = await run(ctx)
}

console.log(success ? '冒烟测试通过' : '冒烟测试失败')
process.exit(success ? 0 : 1)
