/**
 * Agent 运行器：把 LangGraph 图接到浏览器环境上。
 *
 * 负责：
 *   - 申请站点权限、动态注入 content script、与页面通信（PageBridge 实现）；
 *   - 线程（thread_id）管理：开始 / 续跑 / 查询 / 丢弃；
 *   - 把图的状态快照流式推给 UI（streamMode: 'values'）。
 *
 * 图跑在 Side Panel 页面里而不是 service worker：页面不会被 30 秒空闲回收，
 * 且可以直接用 IndexedDB / fetch / chrome.scripting。
 */
import { createFillGraph, type PageBridge } from './graph.ts'
import { getSharedSaver } from './checkpointer.ts'
import type { AgentStateType } from './graph.ts'
import type { FillItem, FormField, FillOutcome, PageError } from './types.ts'

const CONTENT_SCRIPT_FILE = 'content.js'
const THREAD_KEY = 'agentThread'

export interface ThreadRef {
  threadId: string
  tabId: number
  url: string
  startedAt: number
}

export class AgentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AgentError'
  }
}

/* ------------------------------------------------------------------ */
/* 页面桥接                                                            */
/* ------------------------------------------------------------------ */

function originPattern(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return `${u.protocol}//${u.hostname}/*`
  } catch {
    return null
  }
}

export async function ensureHostPermission(url: string): Promise<void> {
  const pattern = originPattern(url)
  if (!pattern) throw new AgentError('当前页面不是普通网页（可能是浏览器内置页或本地文件），无法填表')
  const granted = await chrome.permissions.contains({ origins: [pattern] })
  if (granted) return
  const ok = await chrome.permissions.request({ origins: [pattern] })
  if (!ok) throw new AgentError('未获得该站点的访问权限，无法扫描表单')
}

async function sendToTab<T>(tabId: number, message: unknown): Promise<T> {
  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as T
  } catch {
    throw new AgentError('与页面通信失败，请刷新目标页面后重试')
  }
}

export async function ensureContentScript(tabId: number): Promise<void> {
  try {
    await sendToTab(tabId, { type: 'RF_PING' })
    return
  } catch {
    /* 未注入，继续注入 */
  }
  await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT_FILE] })
}

export function createTabBridge(tabId: number): PageBridge {
  return {
    async scan() {
      await ensureContentScript(tabId)
      const res = await sendToTab<{ ok: boolean; result?: { fields: FormField[]; url: string; title: string; warnings: string[] }; error?: string }>(
        tabId,
        { type: 'RF_SCAN' },
      )
      if (!res?.ok || !res.result) throw new AgentError(res?.error ?? '扫描失败')
      return res.result
    },
    async fill(items: FillItem[]) {
      await ensureContentScript(tabId)
      const res = await sendToTab<{ ok: boolean; result?: { outcomes: FillOutcome[]; errors: PageError[] }; error?: string }>(
        tabId,
        { type: 'RF_FILL', items },
      )
      if (!res?.ok || !res.result) throw new AgentError(res?.error ?? '填充失败')
      return res.result
    },
    async clearMarks() {
      await sendToTab(tabId, { type: 'RF_CLEAR_MARKS' }).catch(() => undefined)
    },
  }
}

/* ------------------------------------------------------------------ */
/* 线程管理                                                            */
/* ------------------------------------------------------------------ */

const graphCache = new Map<number, ReturnType<typeof createFillGraph>>()

function getGraph(tabId: number) {
  let graph = graphCache.get(tabId)
  if (!graph) {
    graph = createFillGraph(createTabBridge(tabId))
    graphCache.set(tabId, graph)
  }
  return graph
}

export async function getActiveTab(): Promise<chrome.tabs.Tab> {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  const isWeb = (tab?: chrome.tabs.Tab) => /^https?:/i.test(tab?.url ?? '')

  // Side Panel 本身也是一个页面：当前活动标签是扩展页时，退回到最近访问过的普通网页
  if (active && isWeb(active)) return active

  const all = await chrome.tabs.query({ lastFocusedWindow: true })
  const web = all.filter(isWeb)
  web.sort((a, b) => {
    const aActive = a.active ? 1 : 0
    const bActive = b.active ? 1 : 0
    if (aActive !== bActive) return bActive - aActive
    return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)
  })
  const picked = web[0] ?? active
  if (!picked?.id) throw new AgentError('没有找到可填表的网页标签页')
  return picked
}

export async function saveThreadRef(ref: ThreadRef | null): Promise<void> {
  if (ref) await chrome.storage.local.set({ [THREAD_KEY]: ref })
  else await chrome.storage.local.remove(THREAD_KEY)
}

export async function loadThreadRef(): Promise<ThreadRef | null> {
  const raw = await chrome.storage.local.get(THREAD_KEY)
  return (raw[THREAD_KEY] as ThreadRef | undefined) ?? null
}

export type UpdateHandler = (state: AgentStateType) => void

/** 流式跑完后取最终状态（末尾可能是 {__interrupt__} 信封，需要回读 checkpoint） */
async function finalState(
  graph: ReturnType<typeof createFillGraph>,
  config: { configurable: { thread_id: string } },
  last: AgentStateType | null,
): Promise<AgentStateType> {
  if (last && typeof last.phase === 'string') return last
  const snapshot = await graph.getState(config)
  return snapshot.values as AgentStateType
}

/** 开始一次新的填表任务：扫描 → 对齐 → 起草，停在人工审核点 */
export async function startFill(
  tabId: number,
  onUpdate: UpdateHandler,
): Promise<{ threadId: string; state: AgentStateType }> {
  const tab = await chrome.tabs.get(tabId)
  if (!tab.url) throw new AgentError('无法读取当前页面地址')
  await ensureHostPermission(tab.url)

  const graph = getGraph(tabId)
  const threadId = `fill-${tabId}-${Date.now()}`
  const config = { configurable: { thread_id: threadId } }

  await saveThreadRef({ threadId, tabId, url: tab.url, startedAt: Date.now() })

  let last: AgentStateType | null = null
  const stream = await graph.stream({ tabId }, { ...config, streamMode: 'values' })
  for await (const chunk of stream) {
    const next = chunk as AgentStateType
    if (next && typeof next.phase === 'string') onUpdate(next)
    last = next
  }
  return { threadId, state: await finalState(graph, config, last) }
}

/** 写入用户决策并继续执行（填充 → 校验 → 必要时修复重试 → 报告） */
export async function resumeFill(
  threadId: string,
  tabId: number,
  decisions: unknown,
  onUpdate: UpdateHandler,
): Promise<AgentStateType> {
  const graph = getGraph(tabId)
  const config = { configurable: { thread_id: threadId } }

  // 决策按「最后一个写状态节点」的身份写回，随后从中断点继续
  await graph.updateState(config, { decisions }, 'draft')

  let last: AgentStateType | null = null
  const stream = await graph.stream(null, { ...config, streamMode: 'values' })
  for await (const chunk of stream) {
    const next = chunk as AgentStateType
    if (next && typeof next.phase === 'string') onUpdate(next)
    last = next
  }
  return finalState(graph, config, last)
}

export async function getFillState(threadId: string, tabId: number): Promise<{
  values: AgentStateType
  next: string[]
  interrupted: boolean
}> {
  const graph = getGraph(tabId)
  const snapshot = await graph.getState({ configurable: { thread_id: threadId } })
  return {
    values: snapshot.values as AgentStateType,
    next: (snapshot.next ?? []) as string[],
    interrupted: (snapshot.next ?? []).length > 0,
  }
}

export async function discardFill(threadId: string, tabId: number): Promise<void> {
  await getSharedSaver().deleteThread(threadId).catch(() => undefined)
  graphCache.delete(tabId)
  await saveThreadRef(null)
}
