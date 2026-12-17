/**
 * 简历文档存取（方案 §4.1）：单一槽位，替换即覆盖。
 *
 * 保存内容：原文件 Blob + 抽取出的纯文本 + 抽取摘要，全部在浏览器本地 IndexedDB，
 * 不上传任何服务器（LLM 解析时才按用户选择的通道发送文本，见方案 §4.4）。
 */
import { deleteDocument, getDocument, putDocument, type StoredDocument } from '../idb.ts'
import {
  detectKind,
  ExtractError,
  extractResumeText,
  unsupportedReason,
  type ExtractResult,
} from './extract.ts'

/** 单一简历槽位：再次上传即替换 */
export const RESUME_DOC_ID = 'resume'
/** 单文件大小上限，防止误传超大文件把扩展存储撑爆 */
export const MAX_RESUME_BYTES = 20 * 1024 * 1024

export interface ResumeDocumentMeta {
  id: string
  name: string
  mime: string
  size: number
  uploadedAt: number
  hasText: boolean
  extract?: StoredDocument['extract']
}

export interface SaveResumeResult {
  meta: ResumeDocumentMeta
  extract: ExtractResult
}

function toMeta(doc: StoredDocument): ResumeDocumentMeta {
  return {
    id: doc.id,
    name: doc.name,
    mime: doc.mime,
    size: doc.size,
    uploadedAt: doc.uploadedAt,
    hasText: Boolean(doc.text && doc.text.trim()),
    extract: doc.extract,
  }
}

/** 校验 + 抽取 + 保存；任一步失败都不写入，保留原有简历 */
export async function saveResumeDocument(file: File): Promise<SaveResumeResult> {
  if (!detectKind(file.name, file.type)) {
    throw new ExtractError(unsupportedReason(file.name, file.type))
  }
  if (file.size === 0) throw new ExtractError('文件为空')
  if (file.size > MAX_RESUME_BYTES) {
    throw new ExtractError(
      `文件过大（${formatBytes(file.size)}），上限 ${formatBytes(MAX_RESUME_BYTES)}`,
    )
  }

  const data = await file.arrayBuffer()
  const extract = await extractResumeText({ data, name: file.name, mime: file.type })

  const doc: StoredDocument = {
    id: RESUME_DOC_ID,
    name: file.name,
    mime: file.type || (extract.kind === 'pdf' ? 'application/pdf' : ''),
    size: file.size,
    uploadedAt: Date.now(),
    blob: new Blob([data], { type: file.type || 'application/octet-stream' }),
    text: extract.text,
    extract: {
      kind: extract.kind,
      charCount: extract.charCount,
      pageCount: extract.pageCount,
      warnings: extract.warnings,
      suspiciousScan: extract.suspiciousScan,
    },
  }

  await putDocument(doc)
  return { meta: toMeta(doc), extract }
}

export async function getResumeDocument(): Promise<StoredDocument | undefined> {
  return getDocument(RESUME_DOC_ID)
}

export async function getResumeDocumentMeta(): Promise<ResumeDocumentMeta | undefined> {
  const doc = await getDocument(RESUME_DOC_ID)
  return doc ? toMeta(doc) : undefined
}

export async function deleteResumeDocument(): Promise<void> {
  await deleteDocument(RESUME_DOC_ID)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

export function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
