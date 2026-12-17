/**
 * LangGraph 可行性自检（任务 11）。
 *
 * 目的：在写正式填表图之前，先确认三件事在浏览器扩展环境里成立——
 *   1. `@langchain/langgraph/web` 入口不依赖 node:async_hooks，能被打包进 MV3；
 *   2. 人工介入闭环可用（浏览器里不能用 `interrupt()`，它依赖 AsyncLocalStorage，
 *      因此用静态中断 `interruptBefore` + `updateState` + `invoke(null)`）；
 *   3. 自写的 IndexedDB checkpointer 能跨「进程被杀」恢复（这里用新建 saver 实例模拟）。
 *
 * 自检通过后，冒烟测试脚本会读取结果。
 */
import { END, START, StateGraph, Annotation } from '@langchain/langgraph/web'
import { IndexedDBSaver } from './checkpointer.ts'

const State = Annotation.Root({
  question: Annotation<string>({ reducer: (_x, y) => y, default: () => '' }),
  decision: Annotation<string>({ reducer: (_x, y) => y, default: () => '' }),
  answer: Annotation<string>({ reducer: (_x, y) => y, default: () => '' }),
  steps: Annotation<string[]>({ reducer: (x, y) => x.concat(y), default: () => [] }),
})

function buildApp(saver: IndexedDBSaver) {
  return new StateGraph(State)
    .addNode('prepare', async (state) => ({ steps: [`prepare:${state.question}`] }))
    .addNode('review', async () => ({ steps: ['review'] }))
    .addNode('fill', async (state) => ({ answer: state.decision, steps: ['fill'] }))
    .addEdge(START, 'prepare')
    .addEdge('prepare', 'review')
    .addEdge('review', 'fill')
    .addEdge('fill', END)
    .compile({ checkpointer: saver, interruptBefore: ['review'] })
}

export interface SelfTestResult {
  ok: boolean
  detail: string[]
  error?: string
}

export async function runAgentSelfTest(threadId = `selftest-${Date.now()}`): Promise<SelfTestResult> {
  const detail: string[] = []
  try {
    const saver = new IndexedDBSaver()
    const app = buildApp(saver)
    const config = { configurable: { thread_id: threadId } }

    // 第一次执行：应当停在 review 之前
    const first = await app.invoke({ question: '确认填充吗？' }, config)
    detail.push(`首轮输出 steps=${JSON.stringify(first.steps)}`)
    const state1 = await app.getState(config)
    detail.push(`中断点 next=${JSON.stringify(state1.next)}`)
    if (!state1.next || !state1.next.includes('review')) throw new Error('未停在 review 之前')

    // 模拟 service worker 被回收：换一个全新的 saver 实例，从 IndexedDB 恢复
    const saver2 = new IndexedDBSaver()
    const app2 = buildApp(saver2)
    const state2 = await app2.getState(config)
    detail.push(`跨实例恢复：next=${JSON.stringify(state2.next)}，steps=${JSON.stringify(state2.values.steps)}`)
    if (!state2.next || state2.next.length === 0) throw new Error('checkpoint 未恢复出待执行节点')

    // 人工决策写回状态，然后继续执行
    await app2.updateState(config, { decision: '确认' }, 'prepare')
    const resumed = await app2.invoke(null, config)
    detail.push(`恢复后 answer=${resumed.answer}，steps=${JSON.stringify(resumed.steps)}`)
    if (resumed.answer !== '确认') throw new Error('人工决策未生效')
    if (!resumed.steps.includes('fill')) throw new Error('未执行到 fill 节点')

    const state3 = await app2.getState(config)
    detail.push(`结束状态 next=${JSON.stringify(state3.next)}`)
    if (state3.next && state3.next.length > 0) throw new Error('图未运行到 END')

    await saver2.deleteThread(threadId)
    detail.push('已清理自检线程')
    return { ok: true, detail }
  } catch (err) {
    return { ok: false, detail, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }
  }
}
