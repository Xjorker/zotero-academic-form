/**
 * 填表工作台：扫描 → 对齐预览 → 人工审核 → 填充 → 校验报告。
 *
 * Agent 是 LangGraph 图（见 lib/agent/graph.ts），这里只负责触发与展示：
 *   - 「扫描当前页面」启动图，停在 fill 之前的静态中断点；
 *   - 用户在预览里勾选/改值后点「执行填充」，决策写回图状态并继续；
 *   - 填充后图自动回读校验，失败会走修复重试环，最后给出报告。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  discardFill,
  getActiveTab,
  getFillState,
  loadThreadRef,
  resumeFill,
  startFill,
  type ThreadRef,
} from '../lib/agent/runner.ts'
import type { AgentStateType } from '../lib/agent/graph.ts'
import type { PlanItem, UserDecision } from '../lib/agent/types.ts'
import { candidatePatterns } from '../lib/agent/align.ts'

interface Draft {
  approved: boolean
  value: string
  path: string
  /** 用户手工改过值或路径：后续图状态更新不再覆盖 */
  dirty?: boolean
}

const LEVEL_LABEL: Record<string, string> = {
  memory: '记忆',
  exact: '精确',
  fuzzy: '模糊',
  llm: '语义',
  manual: '手动',
  none: '未对齐',
}

export function FillPanel() {
  const [state, setState] = useState<AgentStateType | null>(null)
  const [threadId, setThreadId] = useState('')
  const [tabId, setTabId] = useState<number | null>(null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [resumable, setResumable] = useState<ThreadRef | null>(null)
  const [filter, setFilter] = useState<'all' | 'ready' | 'confirm' | 'missing'>('all')

  const pathOptions = useMemo(() => candidatePatterns(), [])

  // 同步草稿：敏感/需确认/待补默认不勾选；用户改过的项保持不动。
  // 注意：图是流式推进的，草稿值可能晚到（如开放性问答起草），未改过的项要跟着刷新。
  const syncDrafts = useCallback((plan: PlanItem[]) => {
    setDrafts((prev) => {
      const next: Record<string, Draft> = {}
      for (const item of plan) {
        const existing = prev[item.fieldId]
        if (existing?.dirty) {
          next[item.fieldId] = existing
          continue
        }
        next[item.fieldId] = {
          approved:
            existing?.approved ??
            (!item.sensitive && !item.needsConfirm && !item.missing && Boolean(item.value.trim())),
          value: item.value,
          path: item.path,
        }
      }
      return next
    })
  }, [])

  // 启动时检查是否有未完成的线程（面板被关闭过）
  useEffect(() => {
    void (async () => {
      const ref = await loadThreadRef()
      if (!ref) return
      try {
        await chrome.tabs.get(ref.tabId)
        setResumable(ref)
      } catch {
        await discardFill(ref.threadId, ref.tabId)
      }
    })()
  }, [])

  const applyState = useCallback(
    (next: AgentStateType) => {
      setState(next)
      syncDrafts(next.plan ?? [])
    },
    [syncDrafts],
  )

  const scan = async () => {
    setBusy(true)
    setError('')
    setNotice('')
    setState(null)
    setDrafts({})
    try {
      const tab = await getActiveTab()
      setTabId(tab.id ?? null)
      const result = await startFill(tab.id as number, applyState)
      setThreadId(result.threadId)
      setNotice('已扫描并完成对齐，请在下方确认后执行填充')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const resume = async () => {
    if (!threadId || tabId === null) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const decisions: UserDecision[] = Object.entries(drafts).map(([fieldId, d]) => ({
        fieldId,
        approved: d.approved,
        value: d.value !== (state?.plan.find((p) => p.fieldId === fieldId)?.value ?? '') ? d.value : undefined,
        path: d.path !== (state?.plan.find((p) => p.fieldId === fieldId)?.path ?? '') ? d.path : undefined,
      }))
      await resumeFill(threadId, tabId, decisions, applyState)
      setNotice('填充完成，请到页面上核对；扩展不会自动提交')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const restore = async () => {
    if (!resumable) return
    setBusy(true)
    setError('')
    try {
      const snapshot = await getFillState(resumable.threadId, resumable.tabId)
      setThreadId(resumable.threadId)
      setTabId(resumable.tabId)
      applyState(snapshot.values)
      setResumable(null)
      setNotice(snapshot.interrupted ? '已恢复未完成的任务，等待你确认' : '已恢复上次的结果')
    } catch (err) {
      setError(`恢复失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  const discard = async () => {
    if (!threadId || tabId === null) return
    setBusy(true)
    try {
      await discardFill(threadId, tabId)
      setState(null)
      setThreadId('')
      setDrafts({})
      setNotice('已丢弃本次任务')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const plan = state?.plan ?? []
  const visible = plan.filter((item) => {
    if (filter === 'all') return true
    if (filter === 'ready') return !item.needsConfirm && !item.missing
    if (filter === 'confirm') return item.needsConfirm && !item.missing
    return item.missing
  })
  const approvedCount = Object.values(drafts).filter((d) => d.approved && d.value.trim()).length

  return (
    <>
      <div className="card">
        <h2>当前页面填表</h2>
        <div className="muted">
          扫描表单 → 字段对齐 → 你确认 → 填充并回读校验。永远停在提交之前，不会自动提交。
        </div>
        <div className="row wrap">
          <button className="primary" onClick={() => void scan()} disabled={busy}>
            {busy ? '执行中…' : '扫描当前页面'}
          </button>
          {threadId && (
            <button className="danger" onClick={() => void discard()} disabled={busy}>
              丢弃任务
            </button>
          )}
        </div>
        {resumable && (
          <div className="row">
            <span className="muted">发现未完成的任务（{resumable.url.slice(0, 40)}）</span>
            <button onClick={() => void restore()} disabled={busy}>
              恢复
            </button>
          </div>
        )}
        {error && <div className="err">{error}</div>}
        {notice && <div className="ok">{notice}</div>}
        {state && state.log.length > 0 && (
          <ul className="log">
            {state.log.slice(-12).map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        )}
      </div>

      {state && plan.length > 0 && (
        <div className="card">
          <h2>对齐预览（{plan.length} 项）</h2>
          <div className="row wrap">
            <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>
              全部
            </button>
            <button className={filter === 'ready' ? 'active' : ''} onClick={() => setFilter('ready')}>
              可直接填
            </button>
            <button className={filter === 'confirm' ? 'active' : ''} onClick={() => setFilter('confirm')}>
              需确认
            </button>
            <button className={filter === 'missing' ? 'active' : ''} onClick={() => setFilter('missing')}>
              待补充
            </button>
          </div>

          <datalist id="rf-paths">
            {pathOptions.map((p) => (
              <option key={p.pattern} value={p.pattern}>
                {p.label}
              </option>
            ))}
          </datalist>

          <div className="row wrap">
            <button
              onClick={() =>
                setDrafts((prev) => {
                  const next = { ...prev }
                  for (const item of plan) {
                    const d = next[item.fieldId]
                    if (!d || item.sensitive || !d.value.trim()) continue
                    next[item.fieldId] = { ...d, approved: true }
                  }
                  return next
                })
              }
            >
              全选可填项
            </button>
            <button
              onClick={() =>
                setDrafts((prev) => {
                  const next = { ...prev }
                  for (const item of plan) {
                    const d = next[item.fieldId]
                    if (d) next[item.fieldId] = { ...d, approved: false }
                  }
                  return next
                })
              }
            >
              全部取消
            </button>
            <span className="muted">敏感字段不会被自动勾选</span>
          </div>

          {visible.map((item) => {
            const draft = drafts[item.fieldId]
            if (!draft) return null
            return (
              <div key={item.fieldId} className={`plan-item${draft.approved ? ' on' : ''}`}>
                <div className="row">
                  <input
                    type="checkbox"
                    checked={draft.approved}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [item.fieldId]: { ...draft, approved: e.target.checked } }))
                    }
                  />
                  <strong>{item.fieldLabel}</strong>
                  {item.required && <span className="badge warn">必填</span>}
                  {item.sensitive && <span className="badge warn">敏感</span>}
                  {item.openAnswer && <span className="badge">问答</span>}
                  <span className="badge">{LEVEL_LABEL[item.level] ?? item.level}</span>
                  {item.missing && <span className="badge warn">模板为空</span>}
                </div>

                <div className="row">
                  <input
                    list="rf-paths"
                    value={draft.path}
                    placeholder="未对齐（可手动填写模板路径）"
                    onChange={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [item.fieldId]: { ...draft, path: e.target.value, dirty: true },
                      }))
                    }
                  />
                </div>

                {item.control === 'textarea' || item.openAnswer ? (
                  <textarea
                    rows={4}
                    value={draft.value}
                    placeholder={item.missing ? '模板里没有，需要你补充' : ''}
                    onChange={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [item.fieldId]: { ...draft, value: e.target.value, dirty: true },
                      }))
                    }
                  />
                ) : (
                  <input
                    value={draft.value}
                    placeholder={item.missing ? '模板里没有，需要你补充' : ''}
                    onChange={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [item.fieldId]: { ...draft, value: e.target.value, dirty: true },
                      }))
                    }
                  />
                )}

                {item.options.length > 0 && (
                  <div className="muted">可选项：{item.options.slice(0, 8).map((o) => o.text).join(' / ')}</div>
                )}
                {item.reason && <div className="muted">依据：{item.reason}</div>}
                {item.basis.length > 0 && <div className="muted">引用事实：{item.basis.join('、')}</div>}
              </div>
            )
          })}

          <div className="row">
            <button className="primary" onClick={() => void resume()} disabled={busy || approvedCount === 0}>
              执行填充（{approvedCount} 项）
            </button>
            <span className="muted">填充后不会提交页面</span>
          </div>
        </div>
      )}

      {state?.report && (
        <div className="card">
          <h2>执行报告</h2>
          <div className="row wrap">
            <span>页面字段 {state.report.totalFields}</span>
            <span>已对齐 {state.report.aligned}</span>
            <span>已填 {state.report.filled}</span>
            <span>失败 {state.report.failed}</span>
            <span>待人工 {state.report.manual}</span>
          </div>
          {state.report.pageErrors.length > 0 && (
            <ul className="warn-list">
              {state.report.pageErrors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
          {state.outcomes.filter((o) => !o.ok).length > 0 && (
            <ul className="warn-list">
              {state.outcomes
                .filter((o) => !o.ok)
                .map((o) => (
                  <li key={o.fieldId}>
                    {state.plan.find((p) => p.fieldId === o.fieldId)?.fieldLabel ?? o.fieldId}：{o.reason ?? '未写入'}
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
    </>
  )
}
