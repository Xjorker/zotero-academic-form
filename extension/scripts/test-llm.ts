/**
 * 在 Node 里实测 LLM 客户端（不走浏览器）。
 * 用法：npm run test:llm
 * 读取 extension/.env 中的 VITE_BUILTIN_LLM_*（不会打印 Key）。
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createOpenAICompatibleClient } from '../src/lib/llm/openaiCompatible.ts'

function loadEnv(): Record<string, string> {
  const file = resolve(process.cwd(), '.env')
  const out: Record<string, string> = {}
  if (!existsSync(file)) return out
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf('=')
    if (idx === -1) continue
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim()
  }
  return out
}

const env = { ...loadEnv(), ...process.env }
const baseUrl = env.VITE_BUILTIN_LLM_BASE_URL ?? ''
const apiKey = env.VITE_BUILTIN_LLM_API_KEY ?? ''
const model = env.VITE_BUILTIN_LLM_MODEL || 'mimo-v2.6-pro'
const fastModel = env.VITE_BUILTIN_LLM_MODEL_FAST || 'mimo-v2.6-flash'

if (!baseUrl || !apiKey) {
  console.error('缺少 VITE_BUILTIN_LLM_BASE_URL / VITE_BUILTIN_LLM_API_KEY（请在 extension/.env 中配置）')
  process.exit(1)
}

const client = createOpenAICompatibleClient({
  id: 'builtin',
  label: '内置 API',
  baseUrl,
  apiKey,
  model,
  fastModel,
})

console.log(`端点：${client.baseUrl}`)
console.log(`模型：pro=${client.models.pro} fast=${client.models.fast}`)

let failed = false

// ① 轻任务连通性
try {
  const r = await client.complete({
    system: '你是一个连通性测试助手，只需回复 OK 两个字符。',
    user: '回复 OK',
    tier: 'fast',
    temperature: 0,
    timeoutMs: 30_000,
  })
  console.log(`[fast] OK · ${r.model} · ${r.elapsedMs}ms · 返回「${r.content.slice(0, 40)}」`)
} catch (err) {
  failed = true
  console.error('[fast] 失败：', err instanceof Error ? err.message : err)
}

// ② 重任务 JSON 结构化抽取（模拟简历解析）
try {
  const r = await client.complete({
    system: '你是简历解析器。只提取文本中明确出现的信息，找不到就留空字符串。只输出 JSON。',
    user:
      '文本："王梓亦，武汉大学计算机技术硕士，2027年6月毕业；本科西南交通大学人工智能2020-2024。实习：腾讯音乐成分识别项目。"\n' +
      '输出：{"profile":{"name":"","highest_degree":"","graduation_date":""},"educations":[{"school":"","major":"","degree":"","end_date":""}],"internships":[{"company":""}]}',
    tier: 'pro',
    json: true,
    timeoutMs: 120_000,
  })
  console.log(`[pro ] OK · ${r.model} · ${r.elapsedMs}ms`)
  console.log('[pro ] data =', JSON.stringify(r.data))
  const data = r.data as { profile?: { name?: string }; educations?: unknown[] }
  if (data?.profile?.name !== '王梓亦' || !Array.isArray(data?.educations) || data.educations.length < 2) {
    failed = true
    console.error('[pro ] 结果不符合预期（姓名或教育经历数量）')
  }
} catch (err) {
  failed = true
  console.error('[pro ] 失败：', err instanceof Error ? err.message : err)
}

process.exit(failed ? 1 : 0)
