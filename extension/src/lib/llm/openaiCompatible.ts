import { LlmError, type LlmClient, type LlmCompleteRequest, type LlmCompleteResult, type LlmTier } from './types.ts'

export interface OpenAICompatibleConfig {
  id: 'custom' | 'builtin'
  label: string
  baseUrl: string
  apiKey: string
  /** 重任务模型（解析简历、起草问答） */
  model: string
  /** 轻任务模型（对齐兜底）；缺省时与 model 相同 */
  fastModel?: string
  defaultTimeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 60_000
const PARSE_TIMEOUT_MS = 120_000
const MAX_ATTEMPTS = 2

function normalizeBaseUrl(baseUrl: string): string {
  let url = baseUrl.trim().replace(/\/+$/, '')
  url = url.replace(/\/chat\/completions$/, '')
  if (!/^https?:\/\//i.test(url)) {
    throw new LlmError('CONFIG', `base_url 非法：${baseUrl}`)
  }
  return url
}

/** 剥离 ```json ... ``` 包裹，兼容模型未严格遵守 json_object 的情况 */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith('```')) return trimmed
  const withoutOpen = trimmed.replace(/^```[a-zA-Z]*\s*\n?/, '')
  return withoutOpen.replace(/\n?```\s*$/, '').trim()
}

/** 从可能夹带前后缀的文本里取出第一个完整 JSON 对象/数组 */
export function extractJsonText(text: string): string {
  const cleaned = stripCodeFence(text)
  const firstObj = cleaned.indexOf('{')
  const firstArr = cleaned.indexOf('[')
  const start =
    firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr)
  if (start === -1) return cleaned
  const openChar = cleaned[start]
  const closeChar = openChar === '{' ? '}' : ']'
  const end = cleaned.lastIndexOf(closeChar)
  return end > start ? cleaned.slice(start, end + 1) : cleaned
}

export function parseJsonContent(text: string): unknown {
  const candidate = extractJsonText(text)
  try {
    return JSON.parse(candidate)
  } catch (err) {
    throw new LlmError('BAD_JSON', `返回内容不是合法 JSON：${(err as Error).message}`, {
      rawContent: text,
    })
  }
}

interface ChatCompletionResponse {
  model?: string
  choices?: Array<{
    message?: { content?: string | null; reasoning_content?: string | null }
    finish_reason?: string
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    completion_tokens_details?: { reasoning_tokens?: number }
  }
  error?: { message?: string; type?: string }
}

async function requestOnce(
  url: string,
  apiKey: string,
  body: unknown,
  timeoutMs: number,
): Promise<ChatCompletionResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await resp.text()
    if (!resp.ok) {
      throw new LlmError('HTTP', `HTTP ${resp.status}：${text.slice(0, 300)}`, { status: resp.status })
    }
    try {
      return JSON.parse(text) as ChatCompletionResponse
    } catch {
      throw new LlmError('HTTP', `响应不是合法 JSON：${text.slice(0, 200)}`, { status: resp.status })
    }
  } catch (err) {
    if (err instanceof LlmError) throw err
    if ((err as Error).name === 'AbortError') {
      throw new LlmError('TIMEOUT', `请求超时（${timeoutMs}ms）`)
    }
    throw new LlmError('NETWORK', `网络错误：${(err as Error).message}`)
  } finally {
    clearTimeout(timer)
  }
}

function isRetryable(err: unknown): boolean {
  if (!(err instanceof LlmError)) return false
  if (err.code === 'NETWORK' || err.code === 'TIMEOUT') return true
  return err.code === 'HTTP' && (err.status === 429 || (err.status ?? 0) >= 500)
}

export function createOpenAICompatibleClient(cfg: OpenAICompatibleConfig): LlmClient {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl)
  if (!cfg.apiKey.trim()) {
    throw new LlmError('CONFIG', '缺少 API Key')
  }
  const models = { pro: cfg.model.trim(), fast: (cfg.fastModel ?? cfg.model).trim() }
  const endpoint = `${baseUrl}/chat/completions`

  return {
    id: cfg.id,
    label: cfg.label,
    baseUrl,
    models,
    async complete(req: LlmCompleteRequest): Promise<LlmCompleteResult> {
      const tier: LlmTier = req.tier ?? 'pro'
      const model = (req.model ?? models[tier]).trim()
      if (!model) throw new LlmError('CONFIG', '缺少模型名')
      const timeoutMs = req.timeoutMs ?? (req.json ? PARSE_TIMEOUT_MS : cfg.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS)

      const body: Record<string, unknown> = {
        model,
        temperature: req.temperature ?? 0.1,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.user },
        ],
      }
      if (req.json) {
        body.response_format = { type: 'json_object' }
      }

      const startedAt = Date.now()
      let lastError: unknown
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          const data = await requestOnce(endpoint, cfg.apiKey.trim(), body, timeoutMs)
          const message = data.choices?.[0]?.message
          // reasoning_content 是思考过程，不作为结果正文
          const content = stripCodeFence(message?.content ?? '')
          if (!content) {
            throw new LlmError('HTTP', '模型返回内容为空')
          }
          const result: LlmCompleteResult = {
            content,
            model: data.model ?? model,
            usage: {
              promptTokens: data.usage?.prompt_tokens,
              completionTokens: data.usage?.completion_tokens,
              totalTokens: data.usage?.total_tokens,
              reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
            },
            elapsedMs: Date.now() - startedAt,
          }
          if (req.json) {
            result.data = parseJsonContent(content)
          }
          return result
        } catch (err) {
          lastError = err
          if (attempt < MAX_ATTEMPTS && isRetryable(err)) continue
          throw err
        }
      }
      throw lastError instanceof Error ? lastError : new LlmError('NETWORK', '未知错误')
    },
  }
}
