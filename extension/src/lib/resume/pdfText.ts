/**
 * PDF 文本项 → 可读纯文本（纯函数，无 pdfjs 依赖，便于在 Node 里单测）。
 *
 * pdf.js 的 getTextContent() 返回的是「文字片段」流，直接用空格拼接会：
 * - 在中文词中间插入空格（如「1257690997@ qq.com」）；
 * - 丢失换行，导致简历的条目结构被压成一行。
 * 这里按 y 坐标重建行、按 x 间隙决定是否补空格。
 */

export interface PdfTextItemLike {
  str?: string
  /** [a, b, c, d, e, f]：e = x，f = y（PDF 用户空间） */
  transform?: number[]
  width?: number
  height?: number
  hasEOL?: boolean
}

const CJK = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff'
const CJK_SPACE_RE = new RegExp(`(?<=[${CJK}])[ \\t]+(?=[${CJK}])`, 'g')
const CJK_PUNCT_SPACE_RE = new RegExp(`(?<=[${CJK}])[ \\t]+(?=[，。、；：！？）》」』%])`, 'g')

/** 把一页的文字片段重建成多行文本 */
export function buildPageText(items: PdfTextItemLike[]): string {
  const lines: string[] = []
  let current = ''
  let prevY: number | null = null
  let prevEndX = 0
  let prevFontHeight = 0

  const flush = () => {
    const trimmed = current.trimEnd()
    if (trimmed.trim()) lines.push(trimmed)
    current = ''
    prevY = null
    prevEndX = 0
  }

  for (const item of items) {
    const str = item.str ?? ''
    const t = item.transform
    const x = t?.[4] ?? 0
    const y = t?.[5] ?? 0
    const fontHeight = Math.abs(t?.[3] ?? item.height ?? 0) || prevFontHeight || 10
    const width = item.width ?? 0

    if (prevY !== null && Math.abs(y - prevY) > Math.max(1.5, fontHeight * 0.35)) {
      flush()
    } else if (current && !current.endsWith(' ') && !str.startsWith(' ')) {
      // 同一行内：间隙超过字宽的一小部分就补空格。
      // 阈值取小值——宁可多补空格（中文之间的空格会在 normalizeExtractedText 里去掉），
      // 也不要漏掉分隔符导致「1257690997@ qq.com」这种把一个词拆开的情况。
      const gap = x - prevEndX
      if (gap > fontHeight * 0.12) current += ' '
    }

    current += str
    prevY = y
    prevEndX = x + width
    prevFontHeight = fontHeight

    if (item.hasEOL) flush()
  }
  flush()

  return lines.join('\n')
}

/** 统一空白与全角空格，去掉中文之间的多余空格 */
export function normalizeExtractedText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(CJK_SPACE_RE, '')
    .replace(CJK_PUNCT_SPACE_RE, '')
    // PDF 常把一个词拆成两段（如「1257690997@」+「qq.com」），这里把紧跟连接符/标点的空格去掉
    .replace(/([@(\[{<\/#&])[ \t]+/g, '$1')
    .replace(/[ \t]+([)\]}>,.;:!?%])/g, '$1')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 去空白后的字符数（判断扫描件用） */
export function countChars(text: string): number {
  return text.replace(/\s/g, '').length
}
