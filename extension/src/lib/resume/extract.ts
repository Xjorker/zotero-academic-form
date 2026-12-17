/**
 * 简历文档文本抽取（方案 §4.1）。
 *
 * - PDF：pdfjs-dist，worker 由扩展本地提供（不走 CDN），禁用 eval 以满足 MV3 CSP。
 *   扫描件 / 图片型 PDF 抽不出文字，这里只做识别与提示，不做 OCR。
 * - DOCX：mammoth.extractRawText。
 *
 * 该模块不依赖 chrome API，Node 里注入 legacy 版 pdfjs 即可单测（见 scripts/test-extract.ts）。
 */
import mammoth from 'mammoth'
import { buildPageText, countChars, normalizeExtractedText, type PdfTextItemLike } from './pdfText.ts'

export type ResumeFileKind = 'pdf' | 'docx'

export interface ExtractResult {
  kind: ResumeFileKind
  /** 规范化后的纯文本（换行保留，中文间无多余空格） */
  text: string
  /** 去空白字符数 */
  charCount: number
  pageCount?: number
  /** 抽取过程中的提示（部分页无文字、mammoth 警告等） */
  warnings: string[]
  /** 疑似扫描件 / 图片型 PDF：文字过少，需用户换文字版或手工补录 */
  suspiciousScan: boolean
}

export interface PdfTextContentLike {
  items: PdfTextItemLike[]
}

export interface PdfPageLike {
  getTextContent(): Promise<PdfTextContentLike>
}

export interface PdfDocumentLike {
  numPages: number
  getPage(pageNumber: number): Promise<PdfPageLike>
  destroy?(): Promise<void>
}

export interface PdfjsModule {
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfDocumentLike> }
  GlobalWorkerOptions?: { workerSrc?: string }
}

export interface MammothLike {
  extractRawText(input: { arrayBuffer: ArrayBuffer }): Promise<{
    value: string
    messages?: Array<{ type: string; message: string }>
  }>
}

export interface ExtractOptions {
  /** 注入 pdfjs 模块（Node 测试用 legacy 构建）；缺省时动态 import('pdfjs-dist') */
  pdfjs?: unknown
  /** pdf.js worker 地址；扩展内默认用 chrome.runtime.getURL('pdf.worker.min.mjs') */
  workerSrc?: string
  /** 注入 mammoth（Node 里需要把 arrayBuffer 转成 Buffer）；缺省用浏览器版 mammoth */
  mammoth?: MammothLike
}

export class ExtractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExtractError'
  }
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

/** 按 MIME 与扩展名判断文档类型；不支持时返回 null */
export function detectKind(name: string, mime?: string): ResumeFileKind | null {
  const lower = name.trim().toLowerCase()
  const m = (mime ?? '').toLowerCase()
  if (m === 'application/pdf' || lower.endsWith('.pdf')) return 'pdf'
  if (m === DOCX_MIME || lower.endsWith('.docx')) return 'docx'
  return null
}

export function unsupportedReason(name: string, mime?: string): string {
  const lower = name.trim().toLowerCase()
  if (lower.endsWith('.doc')) return '暂不支持旧版 .doc，请另存为 .docx 或导出 PDF 后再上传'
  if (lower.endsWith('.pages') || lower.endsWith('.wps')) {
    return '暂不支持该格式，请导出为 .docx 或 PDF 后再上传'
  }
  return `不支持的文件类型（${mime || lower.split('.').pop() || '未知'}），仅支持 PDF 与 DOCX`
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function resolvePdfjs(mod: unknown): PdfjsModule {
  const direct = mod as PdfjsModule | undefined
  if (isRecord(mod) && typeof mod.getDocument === 'function') return direct as PdfjsModule
  if (isRecord(mod) && isRecord(mod.default) && typeof mod.default.getDocument === 'function') {
    return mod.default as unknown as PdfjsModule
  }
  throw new ExtractError('pdf.js 模块不可用')
}

/** pdfjs 6 的现代构建依赖 Promise.try；旧版 Chromium / Node 缺它时补一个等价实现 */
function ensurePromiseTry(): void {
  const P = Promise as PromiseConstructor & {
    try?: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => Promise<unknown>
  }
  if (typeof P.try === 'function') return
  P.try = (fn, ...args) => new Promise((resolve) => resolve(fn(...args)))
}

function defaultWorkerSrc(): string | undefined {
  const g = globalThis as { chrome?: { runtime?: { getURL?: (path: string) => string } } }
  const getURL = g.chrome?.runtime?.getURL
  return typeof getURL === 'function' ? getURL('pdf.worker.min.mjs') : undefined
}

export async function extractPdfText(
  data: ArrayBuffer,
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  ensurePromiseTry()
  const pdfjs = resolvePdfjs(opts.pdfjs ?? (await import('pdfjs-dist')))
  const workerSrc = opts.workerSrc ?? defaultWorkerSrc()
  if (workerSrc && pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerSrc
  }

  let doc: PdfDocumentLike
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(data),
      // MV3 CSP 禁止 eval / new Function
      isEvalSupported: false,
      useSystemFonts: true,
      verbosity: 0,
    }).promise
  } catch (err) {
    const name = (err as { name?: string }).name ?? ''
    if (name === 'PasswordException') {
      throw new ExtractError('PDF 受密码保护，请先解除密码后再上传')
    }
    if (name === 'InvalidPDFException') {
      throw new ExtractError('PDF 文件损坏或格式不受支持')
    }
    throw new ExtractError(`PDF 解析失败：${(err as Error).message}`)
  }

  const warnings: string[] = []
  const emptyPages: number[] = []
  const pages: string[] = []

  try {
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i)
      const content = await page.getTextContent()
      const pageText = buildPageText(content.items ?? [])
      if (!pageText.trim()) emptyPages.push(i)
      pages.push(pageText)
    }
  } finally {
    await doc.destroy?.().catch(() => undefined)
  }

  if (emptyPages.length > 0) {
    warnings.push(`第 ${emptyPages.join('、')} 页未抽取到文字（可能是图片或扫描页）`)
  }

  const text = normalizeExtractedText(pages.join('\n\n'))
  const charCount = countChars(text)
  const suspiciousScan = charCount < 200
  if (suspiciousScan) {
    warnings.push('抽取到的文字极少，疑似扫描件或图片型 PDF；请上传文字版 PDF，或稍后手工补录')
  }

  return { kind: 'pdf', text, charCount, pageCount: doc.numPages, warnings, suspiciousScan }
}

export async function extractDocxText(
  data: ArrayBuffer,
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  const engine = opts.mammoth ?? (mammoth as MammothLike)
  let value = ''
  const warnings: string[] = []
  try {
    const result = await engine.extractRawText({ arrayBuffer: data })
    value = result.value ?? ''
    for (const msg of result.messages ?? []) {
      if (msg.type === 'warning' && warnings.length < 3) warnings.push(msg.message)
    }
  } catch (err) {
    throw new ExtractError(`DOCX 解析失败：${(err as Error).message}`)
  }

  const text = normalizeExtractedText(value)
  const charCount = countChars(text)
  if (charCount < 50) {
    warnings.push('抽取到的文字极少，请确认文档内容不是纯图片')
  }
  return { kind: 'docx', text, charCount, warnings, suspiciousScan: false }
}

/** 按类型分发抽取；不支持的类型抛 ExtractError */
export async function extractResumeText(
  input: { data: ArrayBuffer; name: string; mime?: string },
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  const kind = detectKind(input.name, input.mime)
  if (!kind) throw new ExtractError(unsupportedReason(input.name, input.mime))
  return kind === 'pdf'
    ? extractPdfText(input.data, opts)
    : extractDocxText(input.data, opts)
}
