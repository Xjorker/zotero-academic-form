/** IndexedDB 封装：保存用户上传的简历原文档（Blob）与抽取出的纯文本 */

export interface StoredExtractSummary {
  kind: 'pdf' | 'docx'
  charCount: number
  pageCount?: number
  warnings: string[]
  suspiciousScan: boolean
}

export interface StoredDocument {
  id: string
  name: string
  mime: string
  size: number
  uploadedAt: number
  blob: Blob
  /** 文本抽取结果（pdf.js / mammoth） */
  text?: string
  /** 抽取摘要（页数、警告、是否疑似扫描件） */
  extract?: StoredExtractSummary
}

const DB_NAME = 'resume-form-filler'
const DB_VERSION = 1
const STORE = 'documents'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' })
        store.createIndex('uploadedAt', 'uploadedAt', { unique: false })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('打开 IndexedDB 失败'))
  })
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode)
        const request = fn(transaction.objectStore(STORE))
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('IndexedDB 操作失败'))
        transaction.oncomplete = () => db.close()
      }),
  )
}

export async function putDocument(doc: StoredDocument): Promise<void> {
  await tx('readwrite', (store) => store.put(doc))
}

export async function getDocument(id: string): Promise<StoredDocument | undefined> {
  return tx<StoredDocument | undefined>('readonly', (store) => store.get(id))
}

export async function deleteDocument(id: string): Promise<void> {
  await tx('readwrite', (store) => store.delete(id))
}

export async function clearDocuments(): Promise<void> {
  await tx('readwrite', (store) => store.clear())
}

/** 只取元信息，避免把 Blob 全量读进内存 */
export async function listDocumentMeta(): Promise<
  Array<Omit<StoredDocument, 'blob'> & { hasText: boolean }>
> {
  const all = await tx<StoredDocument[]>('readonly', (store) => store.getAll())
  return all
    .map(({ blob: _blob, ...meta }) => ({ ...meta, hasText: Boolean(meta.text) }))
    .sort((a, b) => b.uploadedAt - a.uploadedAt)
}

export function newDocumentId(): string {
  return `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}
