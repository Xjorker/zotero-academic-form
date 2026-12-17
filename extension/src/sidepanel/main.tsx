import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles.css'
import { App } from './App.tsx'
import { runAgentSelfTest } from '../lib/agent/selftest.ts'
import { discardFill, getFillState, resumeFill, startFill } from '../lib/agent/runner.ts'

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('缺少 #root 挂载点')

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 调试钩子：冒烟 / e2e 测试用它驱动 Agent（页面里的按钮走的是同一条路径）
declare global {
  interface Window {
    __agentSelfTest?: typeof runAgentSelfTest
    __agentDebug?: {
      startFill: typeof startFill
      resumeFill: typeof resumeFill
      getFillState: typeof getFillState
      discardFill: typeof discardFill
    }
  }
}
window.__agentSelfTest = runAgentSelfTest
window.__agentDebug = { startFill, resumeFill, getFillState, discardFill }
