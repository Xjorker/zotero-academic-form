/**
 * 模板校对面板（M2）：把简历解析成内置固定模板，人工校对后保存。
 *
 * 原则：解析结果只是草稿；用户改过的字段标记 source=user，后续重新解析不覆盖。
 */
import { useCallback, useEffect, useState } from 'react'
import {
  SECTIONS,
  OPEN_ANSWER_FIELDS,
  createEmptyItem,
  emptyTemplate,
  hasContent,
  isCurrentVersion,
  normalizeTemplate,
  type ResumeTemplate,
  type SectionKey,
} from '../lib/template/index.ts'
import { getResumeDocument } from '../lib/resume/documents.ts'
import { getResumeTemplate, setResumeTemplate, clearResumeTemplate } from '../lib/storage.ts'
import { parseResumeToTemplate } from '../lib/agent/llmTasks.ts'

interface Props {
  onChanged?: () => void
}

export function TemplatePanel({ onChanged }: Props) {
  const [template, setTemplate] = useState<ResumeTemplate>(emptyTemplate())
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [lowConfidence, setLowConfidence] = useState<string[]>([])
  const [openSection, setOpenSection] = useState<string>('profile')

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      setTemplate(await getResumeTemplate())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const parse = async () => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const doc = await getResumeDocument()
      if (!doc?.text) throw new Error('请先在「简历」页上传简历文档')
      const result = await parseResumeToTemplate(doc.text)
      // 保留用户手填过的字段
      const current = await getResumeTemplate()
      const merged = result.template
      for (const [path, meta] of Object.entries(current.meta)) {
        if (meta.source === 'user' && merged.meta[path] === undefined) {
          merged.meta[path] = meta
        }
      }
      setTemplate(merged)
      setLowConfidence(result.lowConfidence)
      setNotice(`解析完成（${result.model}，${(result.elapsedMs / 1000).toFixed(1)}s）。请核对后点「保存模板」`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    setBusy(true)
    setError('')
    try {
      await setResumeTemplate(template)
      setNotice('模板已保存')
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const updateField = (sectionKey: SectionKey, index: number | undefined, fieldKey: string, value: string) => {
    setTemplate((prev) => {
      const next = structuredClone(prev) as ResumeTemplate
      const container = (next as unknown as Record<string, unknown>)[sectionKey]
      const path = index === undefined ? `${sectionKey}.${fieldKey}` : `${sectionKey}[${index}].${fieldKey}`
      if (Array.isArray(container) && index !== undefined) {
        const item = container[index] as Record<string, string>
        item[fieldKey] = value
      } else if (container && typeof container === 'object') {
        ;(container as Record<string, string>)[fieldKey] = value
      }
      next.meta[path] = { ...(next.meta[path] ?? { source: 'user' }), source: 'user', updatedAt: new Date().toISOString() }
      return next
    })
  }

  const addItem = (sectionKey: SectionKey) => {
    setTemplate((prev) => {
      const next = structuredClone(prev) as ResumeTemplate
      const container = (next as unknown as Record<string, unknown>)[sectionKey]
      if (Array.isArray(container)) container.push(createEmptyItem(sectionKey))
      return next
    })
  }

  const removeItem = (sectionKey: SectionKey, index: number) => {
    setTemplate((prev) => {
      const next = structuredClone(prev) as ResumeTemplate
      const container = (next as unknown as Record<string, unknown>)[sectionKey]
      if (Array.isArray(container)) container.splice(index, 1)
      return next
    })
  }

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'resume-template.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  const importJson = async (file: File) => {
    setError('')
    try {
      const text = await file.text()
      const parsed = normalizeTemplate(JSON.parse(text))
      setTemplate(parsed)
      setNotice('已导入，请核对后保存')
    } catch (err) {
      setError(`导入失败：${(err as Error).message}`)
    }
  }

  const clear = async () => {
    if (!window.confirm('确定清空模板？简历原文档不会被删除。')) return
    await clearResumeTemplate()
    setTemplate(emptyTemplate())
    setLowConfidence([])
    setNotice('模板已清空')
    onChanged?.()
  }

  if (loading) return <div className="card muted">读取模板中…</div>

  const filled = hasContent(template)

  return (
    <div className="card">
      <h2>内置简历模板</h2>
      <div className="muted">
        模板结构固定（网申常见字段穷举），解析后由你校对保存。简历里没有的信息保持为空，不会编造。
      </div>

      <div className="row wrap">
        <button className="primary" onClick={() => void parse()} disabled={busy}>
          {busy ? '处理中…' : '用简历解析'}
        </button>
        <button onClick={() => void save()} disabled={busy || !filled}>
          保存模板
        </button>
        <button onClick={exportJson} disabled={!filled}>
          导出 JSON
        </button>
        <label className="linkish">
          导入 JSON
          <input
            type="file"
            accept="application/json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) void importJson(f)
            }}
          />
        </label>
        <button className="danger" onClick={() => void clear()} disabled={busy || !filled}>
          清空
        </button>
      </div>

      {!isCurrentVersion(template) && (
        <div className="err">
          模板结构版本与当前内置版本不一致（内置模板已升级，新增区块会显示为空），建议重新解析并校对。
        </div>
      )}
      {error && <div className="err">{error}</div>}
      {notice && <div className="ok">{notice}</div>}

      {lowConfidence.length > 0 && (
        <div className="warn-list">
          解析器拿不准的字段（请重点核对）：{lowConfidence.join('、')}
        </div>
      )}

      <div className="section-tabs">
        {SECTIONS.map((s) => (
          <button
            key={s.key}
            className={openSection === s.key ? 'active' : ''}
            onClick={() => setOpenSection(s.key)}
          >
            {s.label}
          </button>
        ))}
        <button className={openSection === 'open_answers' ? 'active' : ''} onClick={() => setOpenSection('open_answers')}>
          开放性问答
        </button>
      </div>

      {SECTIONS.filter((s) => s.key === openSection).map((section) => {
        const container = (template as unknown as Record<string, unknown>)[section.key]
        const items = section.shape === 'array' ? (container as Array<Record<string, string>>) : [container as Record<string, string>]
        return (
          <div key={section.key} className="section">
            <div className="row">
              <strong>{section.label}</strong>
              {section.sensitive && <span className="badge warn">敏感</span>}
              {section.shape === 'array' && (
                <button onClick={() => addItem(section.key)} disabled={busy}>
                  + 添加一段
                </button>
              )}
            </div>
            {items.length === 0 && <div className="muted">暂无内容</div>}
            {items.map((item, index) => (
              <div key={index} className="item">
                {section.shape === 'array' && (
                  <div className="row">
                    <span className="muted">第 {index + 1} 段</span>
                    <button onClick={() => removeItem(section.key, index)} disabled={busy}>
                      删除
                    </button>
                  </div>
                )}
                {section.fields.map((field) => {
                  const path =
                    section.shape === 'array'
                      ? `${section.key}[${index}].${field.key}`
                      : `${section.key}.${field.key}`
                  const meta = template.meta[path]
                  const value = item[field.key] ?? ''
                  return (
                    <div key={field.key} className="field-row">
                      <label title={meta?.evidence ? `原文：${meta.evidence}` : undefined}>
                        {field.label}
                        {field.sensitive && <span className="badge warn">敏感</span>}
                        {meta?.confidence === 'low' && <span className="badge warn">待核对</span>}
                        {meta?.source === 'user' && <span className="badge">已手填</span>}
                      </label>
                      {field.kind === 'longtext' ? (
                        <textarea
                          value={value}
                          rows={3}
                          onChange={(e) => updateField(section.key, section.shape === 'array' ? index : undefined, field.key, e.target.value)}
                        />
                      ) : (
                        <input
                          value={value}
                          onChange={(e) => updateField(section.key, section.shape === 'array' ? index : undefined, field.key, e.target.value)}
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        )
      })}

      {openSection === 'open_answers' && (
        <div className="section">
          <div className="muted">
            开放性问答在填表时由 Agent 起草，必须经你审核（状态变为「已审核」）才会填入页面。
          </div>
          {OPEN_ANSWER_FIELDS.map(({ key, label }) => {
            const answer = template.open_answers[key]
            return (
              <div key={key} className="item">
                <div className="row">
                  <strong>{label}</strong>
                  <span className={`badge ${answer.status === 'approved' ? 'ok' : 'warn'}`}>
                    {answer.status === 'approved' ? '已审核' : answer.status === 'draft' ? '草稿' : '空'}
                  </span>
                </div>
                <textarea
                  rows={4}
                  value={answer.value}
                  onChange={(e) =>
                    setTemplate((prev) => {
                      const next = structuredClone(prev) as ResumeTemplate
                      const target = next.open_answers[key]
                      target.value = e.target.value
                      target.status = e.target.value.trim() ? 'approved' : 'empty'
                      return next
                    })
                  }
                />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
