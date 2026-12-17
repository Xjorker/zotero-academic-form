import { useEffect, useState } from 'react'
import { builtinLlmConfig, isBuiltinLlmAvailable } from '../lib/config.ts'
import { getLlmSettings, getUiPrefs, setUiPrefs, type LlmSettings } from '../lib/storage.ts'
import { ResumePanel } from './ResumePanel.tsx'
import { TemplatePanel } from './TemplatePanel.tsx'
import { FillPanel } from './FillPanel.tsx'

type Tab = 'resume' | 'template' | 'fill'

export function App() {
  const [tab, setTab] = useState<Tab>('resume')
  const [settings, setSettings] = useState<LlmSettings | null>(null)

  useEffect(() => {
    void (async () => {
      const [prefs, llm] = await Promise.all([getUiPrefs(), getLlmSettings()])
      setTab(prefs.lastTab)
      setSettings(llm)
    })()
  }, [])

  const switchTab = (next: Tab) => {
    setTab(next)
    void setUiPrefs({ lastTab: next })
  }

  const chainLabel = !settings
    ? '读取中…'
    : settings.chain === 'custom'
      ? '自配 API Key'
      : isBuiltinLlmAvailable
        ? '内置 API'
        : '内置 API（未配置）'

  return (
    <div className="page">
      <h1>简历填表助手</h1>
      <div className="muted">保存简历文档 → 解析为内置固定模板 → 与网申表单对齐填充（不自动提交）</div>

      <div className="tabs">
        <button className={tab === 'resume' ? 'active' : ''} onClick={() => switchTab('resume')}>
          简历
        </button>
        <button className={tab === 'template' ? 'active' : ''} onClick={() => switchTab('template')}>
          模板
        </button>
        <button className={tab === 'fill' ? 'active' : ''} onClick={() => switchTab('fill')}>
          填表
        </button>
      </div>

      {tab === 'resume' && <ResumePanel />}
      {tab === 'template' && <TemplatePanel />}
      {tab === 'fill' && <FillPanel />}

      <div className="card">
        <h2>LLM 通道</h2>
        <div className="row">
          <label>当前链路</label>
          <span>{chainLabel}</span>
        </div>
        {settings?.chain === 'builtin' && (
          <div className="row">
            <label>内置模型</label>
            <span className="muted">
              {builtinLlmConfig.model} / {builtinLlmConfig.fastModel}
            </span>
          </div>
        )}
        <button onClick={() => chrome.runtime.openOptionsPage()}>打开设置</button>
      </div>
    </div>
  )
}
