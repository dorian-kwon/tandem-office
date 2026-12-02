/**
 * Whether the .hwp the engine is about to write holds the open document, when its page count
 * read back differs from the pages on the screen.
 *
 * The engine lays out a document being edited and a file it opens by partly different rules
 * (rows split over pages, merged rows, stored page starts), so the two page counts can differ
 * with nothing wrong in the file. The document is written both ways, as .hwp and as .hwpx, and
 * each is opened again: two independent writers that give the same pages and the open
 * document's own text wrote it whole. Anything else keeps the refusal.
 */
export function savedCopiesAgree(doc, HwpDocumentCtor = doc?.constructor) {
  if (typeof HwpDocumentCtor !== 'function') return false
  const copies = []
  try {
    for (const bytes of [doc.exportHwp(), doc.exportHwpx()]) {
      copies.push(new HwpDocumentCtor(bytes))
    }
    const [hwp, hwpx] = copies
    const text = doc.getTextFileUnicode()
    return (
      hwp.pageCount() > 0 &&
      hwp.pageCount() === hwpx.pageCount() &&
      hwp.getSectionCount() === doc.getSectionCount() &&
      hwpx.getSectionCount() === doc.getSectionCount() &&
      hwp.getTextFileUnicode() === text &&
      hwpx.getTextFileUnicode() === text
    )
  } catch {
    return false
  } finally {
    for (const copy of copies) copy?.free?.()
  }
}
