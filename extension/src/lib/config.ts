/**
 * 构建期注入的运行配置。
 * 注意：VITE_ 前缀变量会被内联进扩展包，浏览器扩展无法避免被提取，
 * 因此内置 Key 只用于测试/自用，不要提交到版本库（.env 已被忽略）。
 */

const env = import.meta.env

export const builtinLlmConfig = {
  baseUrl: String(env.VITE_BUILTIN_LLM_BASE_URL ?? '').trim(),
  apiKey: String(env.VITE_BUILTIN_LLM_API_KEY ?? '').trim(),
  /** 重任务模型：解析简历、起草问答 */
  model: String(env.VITE_BUILTIN_LLM_MODEL ?? 'mimo-v2.6-pro').trim(),
  /** 轻任务模型：对齐兜底 */
  fastModel: String(env.VITE_BUILTIN_LLM_MODEL_FAST ?? 'mimo-v2.6-flash').trim(),
}

export const isBuiltinLlmAvailable = Boolean(builtinLlmConfig.baseUrl && builtinLlmConfig.apiKey)

/** 展示用脱敏：只留前 6 位与长度，绝不回显完整 Key */
export function maskSecret(secret: string): string {
  const s = secret.trim()
  if (!s) return '(未配置)'
  if (s.length <= 8) return '****'
  return `${s.slice(0, 6)}****（长度 ${s.length}）`
}
