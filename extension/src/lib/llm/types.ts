/** LLM 通道的统一类型定义（与具体服务商无关） */

export type LlmTier = 'pro' | 'fast'

export interface LlmCompleteRequest {
  system: string
  user: string
  /** true 时启用 response_format: { type: 'json_object' }，并把返回解析为对象 */
  json?: boolean
  /** pro：解析简历、起草问答；fast：对齐兜底等轻量任务 */
  tier?: LlmTier
  /** 直接指定模型名，优先于 tier */
  model?: string
  temperature?: number
  timeoutMs?: number
}

export interface LlmUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  reasoningTokens?: number
}

export interface LlmCompleteResult {
  /** 模型返回的正文（已剥离 ```json 包裹） */
  content: string
  /** json=true 且解析成功时存在 */
  data?: unknown
  model: string
  usage?: LlmUsage
  elapsedMs: number
}

export interface LlmClient {
  readonly id: 'custom' | 'builtin'
  readonly label: string
  readonly baseUrl: string
  /** 当前通道可用的模型名（pro / fast） */
  readonly models: { pro: string; fast: string }
  complete(req: LlmCompleteRequest): Promise<LlmCompleteResult>
}

export type LlmErrorCode = 'CONFIG' | 'NETWORK' | 'TIMEOUT' | 'HTTP' | 'BAD_JSON'

export class LlmError extends Error {
  code: LlmErrorCode
  status?: number
  /** BAD_JSON 时保留原始正文，便于做一次修复重试 */
  rawContent?: string

  constructor(code: LlmErrorCode, message: string, opts: { status?: number; rawContent?: string } = {}) {
    super(message)
    this.name = 'LlmError'
    this.code = code
    this.status = opts.status
    this.rawContent = opts.rawContent
  }
}
