import type { EmbeddedFont } from '@genoffice/docx-engine'
import {
  MAX_PDF_BOLD_MARKS,
  PDF_BOLD_ATTRIBUTE,
  PDF_BOLD_ENABLED,
  type PdfBoldMark,
} from '../shared/pdf-bold'

type Family = PdfBoldMark['family']
type Candidate = Pick<PdfBoldMark, 'family' | 'ink'>

const families = new Map<string, Family>([
  ['dotum', 'Dotum'],
  ['\ub3cb\uc6c0', 'Dotum'],
  ['dotumche', 'DotumChe'],
  ['\ub3cb\uc6c0\uccb4', 'DotumChe'],
  ['batangche', 'BatangChe'],
  ['\ubc14\ud0d5\uccb4', 'BatangChe'],
])

function legacyFamily(chain: string): Family | undefined {
  for (const [, doubleQuoted, singleQuoted, bare] of chain.matchAll(
    /(?:^|,)\s*(?:"([^"]+)"|'([^']+)'|([^,]+))/g,
  )) {
    const name = (doubleQuoted ?? singleQuoted ?? bare).trim().toLowerCase()
    if (!name || name === 'genoffice grid strut') continue
    return families.get(name)
  }
  return undefined
}

function opaqueRgb(value: string): number | undefined {
  const m = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(value)
  if (m) return (Number(m[1]) << 16) | (Number(m[2]) << 8) | Number(m[3])
  return undefined
}

async function hasLocalFace(...names: string[]): Promise<boolean> {
  try {
    await new FontFace(
      'GenOffice PDF Face Probe',
      names.map((s) => `local('${s}')`).join(','),
    ).load()
    return true
  } catch {
    return false
  }
}

function collectText(
  pages: readonly HTMLElement[],
  embeddedFamilies: ReadonlySet<Family | undefined>,
) {
  const candidates = new Map<Text, Candidate>()
  const colors = new Set<number>()
  const parents = new Map<HTMLElement, Candidate | null>()
  for (const page of pages) {
    const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const text = walker.currentNode as Text
      const el = text.parentElement
      if (!el || !text.data.trim()) continue
      if (parents.has(el)) {
        const known = parents.get(el)
        if (known) candidates.set(text, known)
        continue
      }
      parents.set(el, null)
      const css = getComputedStyle(el)
      const ink = opaqueRgb(css.webkitTextFillColor || css.color)
      if (ink === undefined) continue
      colors.add(ink)
      if (
        el.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
        el.closest('script,style,math,svg') ||
        !(Number(css.fontWeight) >= 600) ||
        (css.fontStyle && css.fontStyle !== 'normal') ||
        parseFloat(css.webkitTextStrokeWidth) > 0 ||
        (css.textShadow && css.textShadow !== 'none')
      )
        continue
      const family = legacyFamily(css.fontFamily)
      if (family && !embeddedFamilies.has(family)) {
        const candidate = { family, ink }
        parents.set(el, candidate)
        candidates.set(text, candidate)
      }
    }
  }
  return { candidates, colors }
}

const keyOf = ({ family, ink }: Candidate) => `${family}:${ink}`

export async function preparePdfBold(
  pages: readonly HTMLElement[],
  embedded?: readonly EmbeddedFont[],
): Promise<{ marks: PdfBoldMark[]; restore: () => void } | undefined> {
  if (navigator.platform !== 'Win32' || typeof FontFace === 'undefined') return undefined

  const embeddedFamilies = new Set(embedded?.map((face) => legacyFamily(face.family)))
  const { candidates, colors } = collectText(pages, embeddedFamilies)
  if (!candidates.size) return undefined

  const regularOnly = new Set<Family>()
  await Promise.all(
    [...new Set([...candidates.values()].map(({ family }) => family))].map(async (family) => {
      const [regular, bold] = await Promise.all([
        hasLocalFace(family, `${family} Regular`, `${family}-Regular`),
        hasLocalFace(`${family} Bold`, `${family}-Bold`),
      ])
      if (regular && !bold) regularOnly.add(family)
    }),
  )

  const marks = new Map<string, PdfBoldMark>()
  let marker = crypto.getRandomValues(new Uint32Array(1))[0] & 0xffffff
  for (const entry of candidates.values()) {
    const { family, ink } = entry
    if (!regularOnly.has(family)) continue
    const key = keyOf(entry)
    if (marks.has(key)) continue
    if (marks.size >= MAX_PDF_BOLD_MARKS) break
    while (colors.has(marker)) marker = (marker + 1) & 0xffffff
    colors.add(marker)
    marks.set(key, { marker, ink, family })
  }
  if (!marks.size) return undefined

  const undos: Array<() => void> = []
  const undo = () => {
    for (const restore of undos.splice(0)) restore()
  }
  const markPrintSnapshot = () => {
    undo()
    if (
      getComputedStyle(document.documentElement).getPropertyValue(PDF_BOLD_ENABLED).trim() !== '1'
    )
      return
    // The preview reassigns its clone HTML on React renders, including while
    // a save dialog is open. Decorate the current DOM just before printing.
    const live = document.querySelectorAll<HTMLElement>('.pv-page:not(.pv-print-skip)')
    const { candidates: liveText, colors: liveColors } = collectText([...live], embeddedFamilies)
    for (const [text, candidate] of liveText) {
      const mark = marks.get(keyOf(candidate))
      const el = text.parentElement
      if (!el || !mark || liveColors.has(mark.marker)) continue
      if (el.childNodes.length === 1) {
        el.setAttribute(PDF_BOLD_ATTRIBUTE, String(mark.marker))
        undos.push(() => el.removeAttribute(PDF_BOLD_ATTRIBUTE))
      } else {
        const span = document.createElement('span')
        span.setAttribute(PDF_BOLD_ATTRIBUTE, String(mark.marker))
        text.replaceWith(span)
        span.append(text)
        undos.push(() => span.replaceWith(text))
      }
    }
  }
  window.addEventListener('beforeprint', markPrintSnapshot)
  window.addEventListener('afterprint', undo)
  return {
    marks: [...marks.values()],
    restore() {
      window.removeEventListener('beforeprint', markPrintSnapshot)
      window.removeEventListener('afterprint', undo)
      undo()
    },
  }
}
