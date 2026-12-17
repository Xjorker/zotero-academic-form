import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent } from 'react'
import {
  deleteResumeDocument,
  formatBytes,
  formatTime,
  getResumeDocument,
  getResumeDocumentMeta,
  saveResumeDocument,
  type ResumeDocumentMeta,
} from '../lib/resume/documents.ts'
import { getResumeTemplate } from '../lib/storage.ts'
import { hasContent, listLeafEntries } from '../lib/template/index.ts'

const PREVIEW_LIMIT = 1200

export function ResumePanel() {
  const [meta, setMeta] = useState<ResumeDocumentMeta | null>(null)
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [templateInfo, setTemplateInfo] = useState<{ filled: number; has: boolean } | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const loadTemplateInfo = useCallback(async () => {
    const tpl = await getResumeTemplate()
    setTemplateInfo({ filled: listLeafEntries(tpl).length, has: hasContent(tpl) })
  }, [])

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const [docMeta, doc] = await Promise.all([getResumeDocumentMeta(), getResumeDocument()])
      setMeta(docMeta ?? null)
      setText(doc?.text ?? '')
      await loadTemplateInfo()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [loadTemplateInfo])

  useEffect(() => {
    void reload()
  }, [reload])

  const handleFile = async (file: File) => {
    setBusy(true)
    setError('')
    setNotice('')
    setConfirmDelete(false)
    try {
      const { meta: saved, extract } = await saveResumeDocument(file)
      setMeta(saved)
      setText(extract.text)
      setExpanded(false)
      setNotice(
        `已保存并抽取文本：${extract.charCount} 字` +
          (extract.pageCount ? ` · ${extract.pageCount} 页` : ''),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const onPick = () => fileInputRef.current?.click()

  const onInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // 允许重复选择同一个文件
    e.target.value = ''
    if (file) void handleFile(file)
  }

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (file) void handleFile(file)
  }

  const openOriginal = async (download: boolean) => {
    setError('')
    try {
      const doc = await getResumeDocument()
      if (!doc) return
      const url = URL.createObjectURL(doc.blob)
      if (download) {
        const a = document.createElement('a')
        a.href = url
        a.download = doc.name
        a.click()
      } else {
        await chrome.tabs.create({ url })
      }
      setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const remove = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await deleteResumeDocument()
      setMeta(null)
      setText('')
      setConfirmDelete(false)
      setNotice('已删除简历文档')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const shownText = expanded ? text : text.slice(0, PREVIEW_LIMIT)
  const warnings = meta?.extract?.warnings ?? []

  return (
    <>
      <div className="card">
        <h2>简历文档</h2>
        <div
          className={`dropzone${dragging ? ' dragging' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <div>把 PDF / DOCX 简历拖到这里，或</div>
          <button className="primary" onClick={onPick} disabled={busy}>
            {busy ? '处理中…' : meta ? '替换简历' : '选择简历文件'}
          </button>
          <div className="muted">原文件与抽取文本只保存在本机浏览器，不上传服务器</div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            style={{ display: 'none' }}
            onChange={onInputChange}
          />
        </div>

        {error && <div className="err">{error}</div>}
        {notice && <div className="ok">{notice}</div>}

        {loading ? (
          <div className="muted">读取中…</div>
        ) : meta ? (
          <div className="doc">
            <div className="row">
              <strong>{meta.name}</strong>
              <span className="muted">
                {formatBytes(meta.size)} · {formatTime(meta.uploadedAt)}
              </span>
            </div>
            <div className="row">
              <span className="muted">
                {meta.extract?.kind === 'pdf' ? 'PDF' : 'DOCX'}
                {meta.extract?.pageCount ? ` · ${meta.extract.pageCount} 页` : ''}
                {meta.extract ? ` · ${meta.extract.charCount} 字` : ''}
              </span>
              {meta.extract?.suspiciousScan && <span className="badge warn">疑似扫描件</span>}
            </div>

            {warnings.length > 0 && (
              <ul className="warn-list">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}

            <div className="row">
              <button onClick={() => void openOriginal(false)}>查看原文</button>
              <button onClick={() => void openOriginal(true)}>下载</button>
              <button className={confirmDelete ? 'danger' : ''} onClick={() => void remove()} disabled={busy}>
                {confirmDelete ? '再点一次确认删除' : '删除'}
              </button>
              {confirmDelete && (
                <button onClick={() => setConfirmDelete(false)} disabled={busy}>
                  取消
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="muted">尚未上传简历文档。</div>
        )}
      </div>

      {meta && (
        <div className="card">
          <h2>抽取文本</h2>
          <div className="muted">解析简历时会把这段文本交给 LLM；请确认没有乱码或缺页。</div>
          <pre className="preview">{shownText || '(未抽取到文字)'}</pre>
          {text.length > PREVIEW_LIMIT && (
            <button onClick={() => setExpanded((v) => !v)}>
              {expanded ? '收起' : `展开全文（共 ${text.length} 字符）`}
            </button>
          )}
        </div>
      )}

      <div className="card">
        <h2>内置简历模板</h2>
        {templateInfo?.has ? (
          <div className="muted">
            模板已保存 {templateInfo.filled} 个非空字段。到「模板」页签校对，或到「填表」页签直接使用。
          </div>
        ) : (
          <div className="muted">尚未解析。到「模板」页签点「用简历解析」，把抽取文本解析为内置固定模板。</div>
        )}
      </div>
    </>
  )
}
