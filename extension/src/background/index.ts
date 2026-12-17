import { ensureDefaults } from '../lib/storage.ts'
import { testConnection, type LlmTestResult } from '../lib/llm/provider.ts'

/** 点击工具栏图标直接打开 Side Panel */
chrome.runtime.onInstalled.addListener(async () => {
  await ensureDefaults()
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
  } catch (err) {
    console.warn('[resume-filler] 设置 sidePanel 行为失败：', err)
  }
})

chrome.runtime.onStartup.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined)
})

type Message =
  | { type: 'PING' }
  | { type: 'LLM_TEST' }

chrome.runtime.onMessage.addListener((message: Message, _sender, sendResponse) => {
  if (message?.type === 'PING') {
    sendResponse({ ok: true, ts: Date.now() })
    return false
  }

  if (message?.type === 'LLM_TEST') {
    testConnection()
      .then((result: LlmTestResult) => sendResponse(result))
      .catch((err: unknown) =>
        sendResponse({
          ok: false,
          chain: 'builtin',
          label: '-',
          baseUrl: '-',
          error: err instanceof Error ? err.message : String(err),
        } satisfies LlmTestResult),
      )
    return true // 异步响应
  }

  return false
})
