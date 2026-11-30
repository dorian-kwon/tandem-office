export const PDF_BOLD_ATTRIBUTE = 'data-docs-pdf-bold'
export const PDF_BOLD_ENABLED = '--doc-pdf-bold-enabled'
export const PDF_BOLD_FAMILIES = ['Dotum', 'DotumChe', 'BatangChe'] as const
export const MAX_PDF_BOLD_MARKS = 256

export interface PdfBoldMark {
  marker: number
  ink: number
  family: (typeof PDF_BOLD_FAMILIES)[number]
}

export function rgbChannels(color: number): [number, number, number] {
  return [color >>> 16, (color >>> 8) & 255, color & 255]
}
