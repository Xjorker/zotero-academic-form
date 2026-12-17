/**
 * Content Script：表单扫描器 + 填充执行器 + 回读校验。
 *
 * 以 IIFE 单独打包为 dist/content.js，由 Side Panel 通过 chrome.scripting 动态注入，
 * 不在 manifest 里声明常驻 content_scripts（避免申请全站权限）。
 *
 * 三条硬约束：
 *   1. 只读页面、不提交表单；填充动作永远不触发 submit / 点击提交按钮；
 *   2. 填充后必须回读校验，没真正写入的不算已填；
 *   3. 不做验证码绕过、不碰登录态。
 */
import type {
  FieldControl,
  FieldOption,
  FillItem,
  FillOutcome,
  FillResult,
  FormField,
  PageError,
  ScanResult,
} from '../lib/agent/types.ts'

const REGISTRY = new Map<string, HTMLElement>()
/** radio 组的成员（一个 field 对应多个 radio） */
const RADIO_GROUPS = new Map<string, HTMLInputElement[]>()
let scanSeq = 0

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

function normalizeText(text: string): string {
  return text
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isVisible(el: HTMLElement): boolean {
  if (el.getClientRects().length === 0) return false
  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  if (Number(style.opacity) === 0 && el.getAttribute('aria-hidden') !== 'false') return false
  return true
}

function cssPath(el: HTMLElement): string {
  const parts: string[] = []
  let cur: HTMLElement | null = el
  let depth = 0
  while (cur && cur !== document.body && depth < 12) {
    let part = cur.tagName.toLowerCase()
    if (cur.id && document.querySelectorAll(`#${CSS.escape(cur.id)}`).length === 1) {
      parts.unshift(`#${CSS.escape(cur.id)}`)
      break
    }
    const parent: HTMLElement | null = cur.parentElement
    if (parent) {
      const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName)
      if (sameTag.length > 1) {
        part += `:nth-of-type(${sameTag.indexOf(cur) + 1})`
      }
    }
    parts.unshift(part)
    cur = parent
    depth += 1
  }
  return parts.join(' > ')
}

function elementText(el: Element | null | undefined): string {
  if (!el) return ''
  return normalizeText((el as HTMLElement).innerText ?? el.textContent ?? '')
}

/* ------------------------------------------------------------------ */
/* 标签解析                                                            */
/* ------------------------------------------------------------------ */

function textFromIds(ids: string): string {
  return ids
    .split(/\s+/)
    .map((id) => elementText(document.getElementById(id)))
    .filter(Boolean)
    .join(' ')
}

function labelFromTable(el: HTMLElement): string {
  const cell = el.closest('td,th')
  if (!cell) return ''
  const table = cell.closest('table')
  if (!table) return ''
  const row = cell.parentElement as HTMLTableRowElement | null
  if (!row) return ''
  const colIndex = Array.from(row.children).indexOf(cell)

  // 横向表格：表头行给出列名
  const headCells = table.querySelectorAll('thead th, thead td')
  if (headCells.length > colIndex && headCells[colIndex] !== cell) {
    const headText = elementText(headCells[colIndex])
    if (headText) return headText
  }

  // 纵向表格：行首单元格是标签
  const firstCell = row.children[0]
  if (firstCell && firstCell !== cell) {
    const firstText = elementText(firstCell)
    if (firstText && firstText.length <= 40) return firstText
  }
  return ''
}

function nearbyText(el: HTMLElement): string {
  // 1) 同级前一个元素
  let prev = el.previousElementSibling
  while (prev && prev.children.length === 0 && !elementText(prev)) prev = prev.previousElementSibling
  if (prev) {
    const text = elementText(prev)
    if (text && text.length <= 60) return text
  }

  // 2) 父容器里的第一个标签类元素
  const container = el.closest(
    'div,li,td,section,form,fieldset,[class*="form-item"],[class*="field"],[class*="form-group"]',
  )
  if (container) {
    const labelLike = container.querySelector(
      'label,.label,.form-label,.ant-form-item-label,.el-form-item__label,[class*="label"],dt,span',
    )
    if (labelLike && !labelLike.contains(el)) {
      const text = elementText(labelLike)
      if (text && text.length <= 60) return text
    }
    // 3) 父容器自身文本（去掉控件自身）
    const clone = (container as HTMLElement).cloneNode(true) as HTMLElement
    clone.querySelectorAll('input,textarea,select,button').forEach((n) => n.remove())
    const text = elementText(clone)
    if (text && text.length <= 60) return text
  }
  return ''
}

interface LabelInfo {
  label: string
  source: FormField['labelSource']
}

function resolveLabel(el: HTMLElement): LabelInfo {
  const id = el.getAttribute('id')
  if (id) {
    const explicit = document.querySelector(`label[for="${CSS.escape(id)}"]`)
    if (explicit) {
      const text = elementText(explicit)
      if (text) return { label: text, source: 'label-for' }
    }
  }

  const wrapping = el.closest('label')
  if (wrapping) {
    const clone = wrapping.cloneNode(true) as HTMLElement
    clone.querySelectorAll('input,textarea,select,button').forEach((n) => n.remove())
    const text = elementText(clone)
    if (text) return { label: text, source: 'label-for' }
  }

  const aria = el.getAttribute('aria-label')
  if (aria && normalizeText(aria)) return { label: normalizeText(aria), source: 'aria-label' }

  const labelledBy = el.getAttribute('aria-labelledby')
  if (labelledBy) {
    const text = textFromIds(labelledBy)
    if (text) return { label: text, source: 'aria-labelledby' }
  }

  const placeholder = el.getAttribute('placeholder')
  if (placeholder && normalizeText(placeholder)) {
    return { label: normalizeText(placeholder), source: 'placeholder' }
  }

  const title = el.getAttribute('title')
  if (title && normalizeText(title)) return { label: normalizeText(title), source: 'title' }

  const tableLabel = labelFromTable(el)
  if (tableLabel) return { label: tableLabel, source: 'table-header' }

  const nearby = nearbyText(el)
  if (nearby) return { label: nearby, source: 'nearby-text' }

  const name = el.getAttribute('name')
  if (name) return { label: name, source: 'name' }
  if (id) return { label: id, source: 'id' }
  return { label: '', source: 'none' }
}

/** 单选组的组名：优先取组容器上的说明文字，而不是第一个选项的标签 */
function radioGroupLabel(first: HTMLInputElement): string {
  const explicitGroup = first.closest<HTMLElement>('[role=radiogroup],[class*="radio-group"]')
  if (explicitGroup) {
    const aria = explicitGroup.getAttribute('aria-label')
    if (aria && normalizeText(aria)) return normalizeText(aria)
    const labelledBy = explicitGroup.getAttribute('aria-labelledby')
    if (labelledBy) {
      const text = textFromIds(labelledBy)
      if (text) return text
    }
    const legend = elementText(explicitGroup.querySelector('legend'))
    if (legend) return legend
  }

  // 组所在行里、第一个控件之前的说明文字（如 <span>性别</span>）
  const container = first.closest<HTMLElement>('div,li,td,section,form') ?? (first.parentElement as HTMLElement)
  if (container) {
    for (const child of Array.from(container.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = normalizeText(child.textContent ?? '')
        if (text && text.length <= 20) return text
        continue
      }
      const node = child as HTMLElement
      if (node.tagName === 'INPUT' || node.querySelector?.('input')) break
      const text = elementText(node)
      if (text && text.length <= 20) return text
    }
    const prev = container.previousElementSibling
    if (prev) {
      const text = elementText(prev)
      if (text && text.length <= 30) return text
    }
  }

  const fieldsetLegend = elementText(first.closest('fieldset')?.querySelector('legend'))
  if (fieldsetLegend) return fieldsetLegend

  return resolveLabel(first).label || first.name
}

/* ------------------------------------------------------------------ */
/* 区块与可重复块                                                      */
/* ------------------------------------------------------------------ */

function signature(el: Element): string {
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 3).join('.') : ''
  return `${el.tagName}.${cls}`
}

function countControls(root: Element): number {
  return root.querySelectorAll('input,textarea,select,[role=combobox],[aria-haspopup=listbox]').length
}

/** 容器内所有控件的标签集合（用于判断两个容器是不是「同一类重复块」） */
function labelSetOf(container: HTMLElement): Set<string> {
  const set = new Set<string>()
  container.querySelectorAll<HTMLElement>('input,textarea,select,[role=combobox]').forEach((el) => {
    const label = resolveLabel(el).label
    if (label) set.add(normalizeText(label))
  })
  return set
}

function labelOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let hit = 0
  for (const x of a) if (b.has(x)) hit += 1
  return hit / Math.min(a.size, b.size)
}

function blockTitle(container: HTMLElement): string {
  const heading = container.querySelector('h1,h2,h3,h4,h5,h6,legend,.title,[class*="title"],[class*="header"]')
  const text = elementText(heading)
  if (text && text.length <= 30) return text
  const firstLabel = container.querySelector('label,.label,[class*="label"]')
  const labelText = elementText(firstLabel)
  if (labelText && labelText.length <= 30) return labelText
  return ''
}

interface BlockInfo {
  blockIndex: number
  blockKey: string
  section: string
}

function detectBlock(el: HTMLElement): BlockInfo {
  let cur: HTMLElement | null = el
  let depth = 0
  while (cur && cur !== document.body && depth < 10) {
    const parent: HTMLElement | null = cur.parentElement
    if (parent) {
      const sig = signature(cur)
      const sameSig = Array.from(parent.children).filter((c) => signature(c) === sig)
      if (sameSig.length >= 2 && countControls(cur) >= 2) {
        // 只有「标签集合高度相似」的兄弟才算同一类重复块，
        // 否则整页的 fieldset 会被误判成一组多段经历
        const mine = labelSetOf(cur)
        const similar = sameSig.filter((c) => c === cur || labelOverlap(mine, labelSetOf(c as HTMLElement)) >= 0.5)
        if (similar.length >= 2) {
          const index = similar.indexOf(cur)
          const key = blockTitle(cur) || sectionTitle(cur)
          const row = cur.closest('tr')
          if (row) {
            const table = row.closest('table')
            const bodyRows = table ? Array.from(table.querySelectorAll('tbody tr')) : []
            const rowIndex = bodyRows.indexOf(row as HTMLTableRowElement)
            return {
              blockIndex: rowIndex >= 0 ? rowIndex : index,
              blockKey: key || (table ? elementText(table.querySelector('caption')) : ''),
              section: key || sectionTitle(el),
            }
          }
          return { blockIndex: index, blockKey: key, section: key || sectionTitle(el) }
        }
      }
    }
    cur = parent
    depth += 1
  }
  return { blockIndex: 0, blockKey: '', section: sectionTitle(el) }
}

function sectionTitle(el: HTMLElement): string {
  const fieldset = el.closest('fieldset')
  if (fieldset) {
    const legend = elementText(fieldset.querySelector('legend'))
    if (legend) return legend
  }
  // 向上找最近的小标题
  let cur: HTMLElement | null = el
  let depth = 0
  while (cur && cur !== document.body && depth < 8) {
    let prev: Element | null = cur.previousElementSibling
    while (prev) {
      if (/^H[1-6]$/.test(prev.tagName) || /title|header|legend/i.test(prev.className || '')) {
        const text = elementText(prev)
        if (text && text.length <= 40) return text
      }
      prev = prev.previousElementSibling
    }
    cur = cur.parentElement
    depth += 1
  }
  return ''
}

/* ------------------------------------------------------------------ */
/* 扫描                                                                */
/* ------------------------------------------------------------------ */

const NATIVE_INPUT_TYPES = new Set([
  'text',
  'email',
  'tel',
  'number',
  'date',
  'month',
  'url',
  'search',
  'password',
])

function controlOf(el: HTMLElement): FieldControl | null {
  const tag = el.tagName.toLowerCase()
  if (tag === 'textarea') return 'textarea'
  if (tag === 'select') return 'select'
  if (tag === 'input') {
    const type = (el as HTMLInputElement).type || 'text'
    if (type === 'radio') return 'radio'
    if (type === 'checkbox') return 'checkbox'
    if (type === 'file') return 'file'
    if (!NATIVE_INPUT_TYPES.has(type)) return null
    return type === 'date' || type === 'month' ? 'date' : 'text'
  }
  return null
}

function isCustomSelect(el: HTMLElement): boolean {
  if (el.tagName.toLowerCase() === 'select') return false
  const role = el.getAttribute('role')
  if (role === 'combobox' || role === 'listbox') return true
  if (el.getAttribute('aria-haspopup') === 'listbox') return true
  const cls = typeof el.className === 'string' ? el.className : ''
  return /(^|\s|-)(select|dropdown|combobox|picker)(\s|-|$)/i.test(cls)
}

function readOptions(el: HTMLElement): FieldOption[] {
  if (el.tagName.toLowerCase() === 'select') {
    return Array.from((el as HTMLSelectElement).options)
      .filter((o) => !o.disabled)
      .map((o) => ({ value: o.value, text: normalizeText(o.textContent ?? '') }))
      .filter((o) => o.text || o.value)
  }
  return []
}

function currentValueOf(el: HTMLElement): string {
  const tag = el.tagName.toLowerCase()
  if (tag === 'select') {
    const select = el as HTMLSelectElement
    const opt = select.options[select.selectedIndex]
    return opt ? normalizeText(opt.textContent ?? '') : ''
  }
  if (tag === 'input') {
    const input = el as HTMLInputElement
    if (input.type === 'checkbox') return input.checked ? '是' : '否'
    if (input.type === 'radio') return input.checked ? input.value : ''
    return input.value ?? ''
  }
  if (tag === 'textarea') return (el as HTMLTextAreaElement).value ?? ''
  return normalizeText(el.innerText ?? el.textContent ?? '')
}

function detectFramework(): ScanResult['framework'] {
  const win = window as unknown as Record<string, unknown>
  if (win.__REACT_DEVTOOLS_GLOBAL_HOOK__ || document.querySelector('[data-reactroot],#root,#app')?.hasAttribute('data-reactroot')) {
    return 'react'
  }
  if (win.__VUE__ || document.querySelector('[data-v-app],[data-v-]')) return 'vue'
  if (win.getAllAngularTestabilities) return 'angular'
  if (document.querySelector('input[name],select[name]')) return 'none'
  return 'none'
}

function collectCandidates(): HTMLElement[] {
  const out: HTMLElement[] = []
  const seen = new Set<HTMLElement>()

  const push = (el: HTMLElement | null) => {
    if (!el || seen.has(el)) return
    seen.add(el)
    out.push(el)
  }

  // 自定义下拉优先（其内部可能含隐藏 input）
  document.querySelectorAll<HTMLElement>('[role=combobox],[aria-haspopup=listbox]').forEach((el) => {
    if (isVisible(el)) push(el)
  })
  document.querySelectorAll<HTMLElement>('div,span,button').forEach((el) => {
    if (isCustomSelect(el) && isVisible(el) && !el.querySelector('input,select,textarea')) push(el)
  })

  document.querySelectorAll<HTMLElement>('input,textarea,select').forEach((el) => {
    const type = (el as HTMLInputElement).type
    if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset' || type === 'image') {
      return
    }
    // 已被自定义下拉包裹的隐藏 input 不单独成字段
    const wrapper = el.closest('[role=combobox],[aria-haspopup=listbox],[class*="select"]')
    if (wrapper && wrapper !== el && !isVisible(el)) return
    if (!isVisible(el)) return
    push(el)
  })

  return out
}

export function scanForms(): ScanResult {
  scanSeq += 1
  REGISTRY.clear()
  RADIO_GROUPS.clear()

  const warnings: string[] = []
  if (document.querySelector('iframe')) warnings.push('页面含 iframe，iframe 内的表单未扫描')

  const fields: FormField[] = []
  const radioGroups = new Map<string, HTMLInputElement[]>()
  const candidates = collectCandidates()

  for (const el of candidates) {
    const tag = el.tagName.toLowerCase()
    const input = el as HTMLInputElement

    if (tag === 'input' && input.type === 'radio') {
      const name = input.name || cssPath(input)
      const container = input.closest('form') ?? document.body
      const key = `${name}@@${cssPath(container as HTMLElement)}`
      const list = radioGroups.get(key) ?? []
      list.push(input)
      radioGroups.set(key, list)
      continue
    }

    const control = controlOf(el) ?? (isCustomSelect(el) ? 'custom-select' : null)
    if (!control) continue

    const { label, source } = resolveLabel(el)
    const block = detectBlock(el)
    const id = `f${scanSeq}_${fields.length}`

    REGISTRY.set(id, el)
    fields.push({
      id,
      index: fields.length,
      control,
      tag,
      inputType: tag === 'input' ? input.type : '',
      name: el.getAttribute('name') ?? '',
      domId: el.getAttribute('id') ?? '',
      label,
      labelSource: source,
      placeholder: el.getAttribute('placeholder') ?? '',
      required:
        el.hasAttribute('required') ||
        el.getAttribute('aria-required') === 'true' ||
        /必填|required|\*/.test(label),
      disabled: (el as HTMLInputElement).disabled === true || el.getAttribute('aria-disabled') === 'true',
      readOnly: (el as HTMLInputElement).readOnly === true,
      hidden: !isVisible(el),
      currentValue: currentValueOf(el),
      options: readOptions(el),
      pattern: el.getAttribute('pattern') ?? '',
      maxLength: Number(el.getAttribute('maxlength') ?? 0) || 0,
      min: el.getAttribute('min') ?? '',
      max: el.getAttribute('max') ?? '',
      section: block.section,
      blockIndex: block.blockIndex,
      blockKey: block.blockKey,
      inRepeatableBlock: Boolean(block.blockKey),
      selector: cssPath(el),
    })
  }

  // radio 组
  for (const [, radios] of radioGroups) {
    if (radios.length === 0) continue
    const first = radios[0]
    const { source } = resolveLabel(first)
    const groupLabel = radioGroupLabel(first)
    const block = detectBlock(first)
    const id = `f${scanSeq}_${fields.length}`
    RADIO_GROUPS.set(id, radios)
    fields.push({
      id,
      index: fields.length,
      control: 'radio',
      tag: 'input',
      inputType: 'radio',
      name: first.name,
      domId: first.id,
      label: normalizeText(groupLabel),
      labelSource: source,
      placeholder: '',
      required: radios.some((r) => r.required),
      disabled: radios.every((r) => r.disabled),
      readOnly: false,
      hidden: false,
      currentValue: radios.find((r) => r.checked)?.value ?? '',
      options: radios.map((r) => ({
        value: r.value,
        text: resolveLabel(r).label || r.value,
      })),
      pattern: '',
      maxLength: 0,
      min: '',
      max: '',
      section: block.section,
      blockIndex: block.blockIndex,
      blockKey: block.blockKey,
      inRepeatableBlock: Boolean(block.blockKey),
      selector: cssPath(first),
    })
  }

  fields.sort((a, b) => a.index - b.index)
  return {
    url: location.href,
    title: document.title,
    fields,
    framework: detectFramework(),
    warnings,
  }
}

/* ------------------------------------------------------------------ */
/* 填充                                                                */
/* ------------------------------------------------------------------ */

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el.tagName.toLowerCase() === 'textarea'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
  if (descriptor?.set) descriptor.set.call(el, value)
  else el.value = value

  // React 受控组件：同步内部 value tracker，否则 React 认为值没变
  const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
  tracker?.setValue(el.value === value ? '' : el.value)

  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  el.dispatchEvent(new Event('blur', { bubbles: true }))
}

function markField(el: HTMLElement, ok: boolean): void {
  el.setAttribute('data-rf-filled', ok ? 'ok' : 'fail')
  el.style.outline = ok ? '2px solid #2f9e6b' : '2px solid #d64545'
  el.style.outlineOffset = '1px'
}

export function clearMarks(): void {
  document.querySelectorAll('[data-rf-filled]').forEach((el) => {
    el.removeAttribute('data-rf-filled')
    ;(el as HTMLElement).style.outline = ''
    ;(el as HTMLElement).style.outlineOffset = ''
  })
}

function normalizeForCompare(text: string): string {
  return normalizeText(text).toLowerCase().replace(/[\s()（）【】\[\]]/g, '')
}

function matchOption(options: FieldOption[], target: string): FieldOption | undefined {
  const want = normalizeForCompare(target)
  if (!want) return undefined
  return (
    options.find((o) => normalizeForCompare(o.text) === want) ??
    options.find((o) => normalizeForCompare(o.value) === want) ??
    options.find((o) => normalizeForCompare(o.text).includes(want)) ??
    options.find((o) => want.includes(normalizeForCompare(o.text)) && normalizeForCompare(o.text).length > 0)
  )
}

/** 把模板里的日期转成目标格式 */
function formatDate(value: string, format?: string, inputType?: string): string {
  const raw = value.trim()
  if (!raw) return raw
  const m = raw.match(/(\d{4})\D{0,3}(\d{1,2})?\D{0,3}(\d{1,2})?/)
  if (!m) return raw
  const year = m[1]
  const month = m[2] ? m[2].padStart(2, '0') : ''
  const day = m[3] ? m[3].padStart(2, '0') : ''
  const target = format || (inputType === 'month' ? 'YYYY-MM' : inputType === 'date' ? 'YYYY-MM-DD' : '')
  if (!target) return raw
  if (target === 'YYYY') return year
  if (target === 'YYYY-MM') return month ? `${year}-${month}` : year
  if (target === 'YYYY-MM-DD') return day ? `${year}-${month}-${day}` : month ? `${year}-${month}` : year
  if (target === 'YYYY/MM/DD') return day ? `${year}/${month}/${day}` : `${year}/${month}`
  if (target === 'YYYY年MM月') return month ? `${year}年${month}月` : `${year}年`
  return raw
}

async function fillCustomSelect(el: HTMLElement, optionText: string): Promise<boolean> {
  const before = normalizeForCompare(currentValueOf(el))
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  el.click()
  await sleep(180)

  const controls = el.getAttribute('aria-controls')
  const listbox =
    (controls && document.getElementById(controls)) ||
    document.querySelector<HTMLElement>('[role=listbox]:not([hidden])') ||
    document.querySelector<HTMLElement>('.ant-select-dropdown:not(.ant-select-dropdown-hidden),.el-select-dropdown')

  if (!listbox) return false
  const options = Array.from(listbox.querySelectorAll<HTMLElement>('[role=option],li,.ant-select-item,.el-select-dropdown__item'))
  const want = normalizeForCompare(optionText)
  const target =
    options.find((o) => normalizeForCompare(elementText(o)) === want) ??
    options.find((o) => normalizeForCompare(elementText(o)).includes(want))
  if (!target) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    return false
  }
  target.click()
  await sleep(120)
  return normalizeForCompare(currentValueOf(el)) !== before || normalizeForCompare(currentValueOf(el)).includes(want)
}

async function fillOne(item: FillItem): Promise<FillOutcome> {
  const radios = RADIO_GROUPS.get(item.fieldId)
  const el = REGISTRY.get(item.fieldId)
  const expected = item.value

  if (!el && !radios) {
    return { fieldId: item.fieldId, ok: false, actual: '', expected, reason: '字段已不在页面上（页面可能已刷新）' }
  }

  try {
    if (radios) {
      const want = normalizeForCompare(item.optionText ?? item.value)
      const target =
        radios.find((r) => normalizeForCompare(resolveLabel(r).label) === want) ??
        radios.find((r) => normalizeForCompare(r.value) === want) ??
        radios.find((r) => normalizeForCompare(resolveLabel(r).label).includes(want))
      if (!target) {
        return { fieldId: item.fieldId, ok: false, actual: '', expected, reason: '未找到匹配的选项' }
      }
      target.click()
      target.dispatchEvent(new Event('change', { bubbles: true }))
      const actual = target.checked ? (resolveLabel(target).label || target.value) : ''
      markField(target, target.checked)
      return { fieldId: item.fieldId, ok: target.checked, actual, expected }
    }

    if (!el) {
      return { fieldId: item.fieldId, ok: false, actual: '', expected, reason: '字段已不在页面上' }
    }
    if ((el as HTMLInputElement).disabled) {
      return { fieldId: item.fieldId, ok: false, actual: '', expected, reason: '控件被禁用' }
    }
    if ((el as HTMLInputElement).readOnly) {
      return { fieldId: item.fieldId, ok: false, actual: '', expected, reason: '控件只读' }
    }

    const control = controlOf(el) ?? (isCustomSelect(el) ? 'custom-select' : null)

    if (control === 'file') {
      return { fieldId: item.fieldId, ok: false, actual: '', expected, reason: '文件上传需手动选择' }
    }

    if (control === 'checkbox') {
      const input = el as HTMLInputElement
      const want = /^(是|同意|接受|true|1|yes|on|checked)$/i.test(item.value.trim())
      if (input.checked !== want) input.click()
      markField(input, input.checked === want)
      return {
        fieldId: item.fieldId,
        ok: input.checked === want,
        actual: input.checked ? '是' : '否',
        expected,
        reason: input.checked === want ? undefined : '勾选状态未改变',
      }
    }

    if (control === 'select') {
      const select = el as HTMLSelectElement
      const options = readOptions(select)
      const option = matchOption(options, item.optionText ?? item.value)
      if (!option) {
        return { fieldId: item.fieldId, ok: false, actual: currentValueOf(select), expected, reason: '下拉框没有可匹配的选项' }
      }
      select.value = option.value
      select.dispatchEvent(new Event('input', { bubbles: true }))
      select.dispatchEvent(new Event('change', { bubbles: true }))
      const actual = currentValueOf(select)
      const ok = normalizeForCompare(actual) === normalizeForCompare(option.text) || select.value === option.value
      markField(select, ok)
      return { fieldId: item.fieldId, ok, actual, expected, reason: ok ? undefined : '下拉值未生效' }
    }

    if (control === 'custom-select') {
      const ok = await fillCustomSelect(el, item.optionText ?? item.value)
      const actual = currentValueOf(el)
      markField(el, ok)
      return { fieldId: item.fieldId, ok, actual, expected, reason: ok ? undefined : '自定义下拉未选中目标项' }
    }

    // 文本类
    const input = el as HTMLInputElement | HTMLTextAreaElement
    const value =
      control === 'date'
        ? formatDate(item.value, item.dateFormat, (input as HTMLInputElement).type)
        : item.value
    input.focus()
    setNativeValue(input, value)
    await sleep(30)
    const actual = input.value ?? ''
    const ok = normalizeForCompare(actual) === normalizeForCompare(value)
    markField(input, ok)
    return {
      fieldId: item.fieldId,
      ok,
      actual,
      expected: value,
      reason: ok ? undefined : '回读值与预期不一致',
    }
  } catch (err) {
    return {
      fieldId: item.fieldId,
      ok: false,
      actual: '',
      expected,
      reason: `填充异常：${(err as Error).message}`,
    }
  }
}

export function scanPageErrors(): PageError[] {
  const errors: PageError[] = []
  const seen = new Set<string>()

  const push = (message: string, fieldId?: string) => {
    const text = normalizeText(message)
    if (!text || text.length > 120 || seen.has(text)) return
    seen.add(text)
    errors.push({ fieldId, message: text })
  }

  document.querySelectorAll<HTMLElement>('[aria-invalid="true"]').forEach((el) => {
    const id = Array.from(REGISTRY.entries()).find(([, node]) => node === el)?.[0]
    const container = el.closest('[class*="form-item"],[class*="field"],div,li,td')
    const describedBy = el.getAttribute('aria-describedby')
    const message =
      elementText(container?.querySelector('[class*="error"],[class*="explain"],[class*="help"]')) ||
      (describedBy ? textFromIds(describedBy) : '')
    push(message || '控件校验未通过', id)
  })

  document
    .querySelectorAll<HTMLElement>(
      '.error,.ant-form-item-explain-error,.el-form-item__error,.invalid-feedback,[class*="error-msg"],[class*="field-error"]',
    )
    .forEach((el) => {
      if (isVisible(el)) push(elementText(el))
    })

  return errors
}

export async function fillFields(items: FillItem[]): Promise<FillResult> {
  const outcomes: FillOutcome[] = []
  const skipped: FillResult['skipped'] = []

  for (const item of items) {
    if (item.value === undefined || item.value === null) {
      skipped.push({ fieldId: item.fieldId, reason: '没有可填的值' })
      continue
    }
    const outcome = await fillOne(item)
    outcomes.push(outcome)
  }

  await sleep(250)
  return { outcomes, errors: scanPageErrors(), skipped }
}

/* ------------------------------------------------------------------ */
/* 消息入口                                                            */
/* ------------------------------------------------------------------ */

type Message =
  | { type: 'RF_PING' }
  | { type: 'RF_SCAN' }
  | { type: 'RF_FILL'; items: FillItem[] }
  | { type: 'RF_CLEAR_MARKS' }

const INSTALL_FLAG = '__resumeFillerContentInstalled__'

if (!(window as unknown as Record<string, unknown>)[INSTALL_FLAG]) {
  ;(window as unknown as Record<string, unknown>)[INSTALL_FLAG] = true
  chrome.runtime.onMessage.addListener((message: Message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false

    if (message.type === 'RF_PING') {
      sendResponse({ ok: true, url: location.href })
      return false
    }
    if (message.type === 'RF_SCAN') {
      try {
        sendResponse({ ok: true, result: scanForms() })
      } catch (err) {
        sendResponse({ ok: false, error: (err as Error).message })
      }
      return false
    }
    if (message.type === 'RF_FILL') {
      fillFields(message.items)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err: unknown) => sendResponse({ ok: false, error: (err as Error).message }))
      return true
    }
    if (message.type === 'RF_CLEAR_MARKS') {
      clearMarks()
      sendResponse({ ok: true })
      return false
    }
    return false
  })
}
