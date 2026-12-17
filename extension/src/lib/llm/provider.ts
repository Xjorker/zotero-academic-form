/**
 * LlmProvider：屏蔽「链路 A 自配 Key」与「链路 B 内置 API」的差异。
 * 上层（简历解析、对齐兜底、问答起草）只调用 complete()。
 */
import { createOpenAICompatibleClient } from './openaiCompatible.ts'
import { LlmError, type LlmClient, type LlmCompleteRequest, type LlmCompleteResult } from './types.ts'
import { builtinLlmConfig, isBuiltinLlmAvailable } from '../config.ts'
import { getLlmSettings, type LlmSettings } from '../storage.ts'

export interface LlmTestResult {
  ok: boolean
  chain: 'custom' | 'builtin'
  label: string
  baseUrl: string
  model?: string
  elapsedMs?: number
  sample?: string
  error?: string
}

export function createBuiltinClient(): LlmClient {
  if (!isBuiltinLlmAvailable) {
    throw new LlmError('CONFIG', '内置 API 未配置（缺少构建期环境变量）')
  }
  return createOpenAICompatibleClient({
    id: 'builtin',
    label: '内置 API',
    baseUrl: builtinLlmConfig.baseUrl,
    apiKey: builtinLlmConfig.apiKey,
    model: builtinLlmConfig.model,
    fastModel: builtinLlmConfig.fastModel,
  })
}

export function createCustomClient(settings: LlmSettings): LlmClient {
  const { baseUrl, apiKey, model, fastModel } = settings.custom
  if (!baseUrl.trim() || !apiKey.trim() || !model.trim()) {
    throw new LlmError('CONFIG', '自配链路缺少 base_url / API Key / 模型名')
  }
  return createOpenAICompatibleClient({
    id: 'custom',
    label: '自配 API Key',
    baseUrl,
    apiKey,
    model,
    fastModel: fastModel.trim() || model,
  })
}

/** 按当前设置解析出可用客户端；当前链路不可用时抛 LlmError(CONFIG) */
export async function resolveClient(settings?: LlmSettings): Promise<LlmClient> {
  const cfg = settings ?? (await getLlmSettings())
  return cfg.chain === 'custom' ? createCustomClient(cfg) : createBuiltinClient()
}

export async function complete(req: LlmCompleteRequest): Promise<LlmCompleteResult> {
  const client = await resolveClient()
  return client.complete(req)
}

/** 连通性测试：发一条极短请求，验证链路可用 */
export async function testConnection(settings?: LlmSettings): Promise<LlmTestResult> {
  const cfg = settings ?? (await getLlmSettings())
  try {
    const client = cfg.chain === 'custom' ? createCustomClient(cfg) : createBuiltinClient()
    const result = await client.complete({
      system: '你是一个连通性测试助手，只需回复 OK 两个字符。',
      user: '回复 OK',
      tier: 'fast',
      temperature: 0,
      timeoutMs: 30_000,
    })
    return {
      ok: true,
      chain: client.id,
      label: client.label,
      baseUrl: client.baseUrl,
      model: result.model,
      elapsedMs: result.elapsedMs,
      sample: result.content.slice(0, 80),
    }
  } catch (err) {
    const client =
      cfg.chain === 'custom'
        ? { id: 'custom' as const, label: '自配 API Key', baseUrl: cfg.custom.baseUrl }
        : { id: 'builtin' as const, label: '内置 API', baseUrl: builtinLlmConfig.baseUrl }
    return {
      ok: false,
      chain: client.id,
      label: client.label,
      baseUrl: client.baseUrl,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
