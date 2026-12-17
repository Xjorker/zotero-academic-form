import { useEffect, useState } from 'react'
import { builtinLlmConfig, isBuiltinLlmAvailable, maskSecret } from '../lib/config.ts'
import {
  DEFAULT_LLM_SETTINGS,
  getLlmSettings,
  setLlmSettings,
  type LlmChain,
  type LlmSettings,
} from '../lib/storage.ts'
import { testConnection, type LlmTestResult } from '../lib/llm/provider.ts'

export function App() {
  const [settings, setSettings] = useState<LlmSettings>(DEFAULT_LLM_SETTINGS)
  const [loaded, setLoaded] = useState(false)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<LlmTestResult | null>(null)
  const [savedHint, setSavedHint] = useState('')

  useEffect(() => {
    void (async () => {
      setSettings(await getLlmSettings())
      setLoaded(true)
    })()
  }, [])

  const update = (patch: Partial<LlmSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }))
    setSavedHint('')
  }

  const updateCustom = (patch: Partial<LlmSettings['custom']>) => {
    setSettings((prev) => ({ ...prev, custom: { ...prev.custom, ...patch } }))
    setSavedHint('')
  }

  const save = async () => {
    await setLlmSettings(settings)
    setSavedHint('已保存')
  }

  const runTest = async () => {
    setTesting(true)
    setResult(null)
    try {
      // 用当前界面上的配置测试（无需先保存）
      setResult(await testConnection(settings))
    } finally {
      setTesting(false)
    }
  }

  const setChain = (chain: LlmChain) => update({ chain })

  if (!loaded) {
    return <div className="page muted">读取设置中…</div>
  }

  return (
    <div className="page">
      <h1>设置</h1>
      <div className="muted">简历数据保存在本机浏览器；走内置 API 时简历文本会经该服务。</div>

      <div className="card">
        <h2>LLM 通道</h2>
        <div className="row">
          <label>
            <input
              type="radio"
              name="chain"
              checked={settings.chain === 'builtin'}
              onChange={() => setChain('builtin')}
            />{' '}
            内置 API
          </label>
          <label>
            <input
              type="radio"
              name="chain"
              checked={settings.chain === 'custom'}
              onChange={() => setChain('custom')}
            />{' '}
            自配 API Key
          </label>
        </div>

        {settings.chain === 'builtin' ? (
          <>
            <div className="row">
              <label>端点</label>
              <code>{builtinLlmConfig.baseUrl || '(未配置)'}</code>
            </div>
            <div className="row">
              <label>模型</label>
              <span className="muted">
                {builtinLlmConfig.model}（重任务）/ {builtinLlmConfig.fastModel}（轻任务）
              </span>
            </div>
            <div className="row">
              <label>Key</label>
              <span className="muted">
                {isBuiltinLlmAvailable ? maskSecret(builtinLlmConfig.apiKey) : '(未配置)'}
              </span>
            </div>
            {!isBuiltinLlmAvailable && (
              <div className="err">
                当前构建未注入内置 Key，请改用自配 API Key，或在 extension/.env 中配置后重新构建。
              </div>
            )}
            <div className="muted">
              使用内置 API 时，简历文本会发送到上述端点。注重隐私请改用自配 Key。
            </div>
          </>
        ) : (
          <>
            <div className="row">
              <label>base_url</label>
              <input
                type="text"
                placeholder="https://api.example.com/v1"
                value={settings.custom.baseUrl}
                onChange={(e) => updateCustom({ baseUrl: e.target.value })}
              />
            </div>
            <div className="row">
              <label>API Key</label>
              <input
                type="password"
                placeholder="只保存在本机，不回显"
                value={settings.custom.apiKey}
                onChange={(e) => updateCustom({ apiKey: e.target.value })}
              />
            </div>
            <div className="row">
              <label>模型</label>
              <input
                type="text"
                placeholder="重任务模型，如 mimo-v2.6-pro"
                value={settings.custom.model}
                onChange={(e) => updateCustom({ model: e.target.value })}
              />
            </div>
            <div className="row">
              <label>轻任务模型</label>
              <input
                type="text"
                placeholder="可留空，默认同模型"
                value={settings.custom.fastModel}
                onChange={(e) => updateCustom({ fastModel: e.target.value })}
              />
            </div>
            <div className="muted">需要 OpenAI 兼容接口（/chat/completions）。首次使用会申请该域名权限。</div>
          </>
        )}

        <div className="row" style={{ marginTop: 10 }}>
          <button className="primary" onClick={save}>
            保存
          </button>
          <button onClick={runTest} disabled={testing}>
            {testing ? '测试中…' : '测试连接'}
          </button>
          {savedHint && <span className="ok">{savedHint}</span>}
        </div>

        {result && (
          <div className={result.ok ? 'ok' : 'err'}>
            {result.ok
              ? `连通正常：${result.label} · ${result.model} · ${result.elapsedMs}ms · 返回「${result.sample}」`
              : `连接失败：${result.label} · ${result.error}`}
          </div>
        )}
      </div>

      <div className="card">
        <h2>隐私与边界</h2>
        <ul>
          <li>简历文档与模板数据保存在本机浏览器（IndexedDB / chrome.storage.local）。</li>
          <li>身份证、期望薪资、家庭成员等敏感字段默认不自动填充。</li>
          <li>不会自动点击提交按钮，不做验证码绕过与批量投递。</li>
        </ul>
      </div>
    </div>
  )
}
