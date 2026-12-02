import { describe, expect, it } from 'vitest'
import {
  addCloneStyle,
  orderedCounterValues,
  prunedCloneHtml,
  prunedRowsHtml,
  shouldPruneClones,
  type CloneChild,
  type CloneRowGroup,
} from '../src/renderer/components/PaginationPreview'

const kid = (partial: Partial<CloneChild> & Pick<CloneChild, 'html' | 'vTop' | 'vBottom'>) => ({
  mt: 0,
  mb: 0,
  zero: false,
  ...partial,
})

/** spacer heights in document order, parsed from the pruned HTML */
const spacerHeights = (html: string): number[] =>
  [...html.matchAll(/pv-prune-spacer" style="[^"]*height:([\d.]+)px/g)].map((m) =>
    Math.round(Number(m[1])),
  )

// window pad is 2000px (CLONE_PRUNE_PAD): from=10000/to=11000 keeps [8000, 13000]
const FROM = 10000
const TO = 11000

describe('prunedCloneHtml', () => {
  it('keeps in-window blocks verbatim without spacers', () => {
    const kids = [
      kid({ html: '<p id="a"></p>', vTop: 8100, vBottom: 8200 }),
      kid({ html: '<p id="b"></p>', vTop: 8300, vBottom: 8400 }),
    ]
    const out = prunedCloneHtml(kids, FROM, TO)
    expect(out).toBe('<p id="a"></p><p id="b"></p>')
  })

  it('replaces a leading pruned run with a spacer that restores the next block top', () => {
    const kids = [
      kid({ html: '<p id="p"></p>', vTop: 0, vBottom: 500, mb: 5 }),
      kid({ html: '<p id="a"></p>', vTop: 9000, vBottom: 9200, mt: 10 }),
    ]
    const out = prunedCloneHtml(kids, FROM, TO)
    expect(out).not.toContain('id="p"')
    // the spacer alone reaches A's border top; the margin before it is gone
    expect(spacerHeights(out)).toEqual([9000])
  })

  it('spacer after a mid-run kept block excludes the space before it', () => {
    const kids = [
      kid({ html: '<p id="a"></p>', vTop: 8100, vBottom: 8200, mb: 10 }),
      kid({ html: '<p id="p1"></p>', vTop: 13500, vBottom: 14000 }),
      kid({ html: '<p id="b"></p>', vTop: 8500, vBottom: 8600, mt: 20 }),
    ]
    // contrived order aside: any kept block after a pruned run gets a spacer
    // based on the previous kept block's margin edge (8200 + 10)
    const out = prunedCloneHtml(kids, FROM, TO)
    expect(spacerHeights(out)).toEqual([8500 - (8200 + 10)])
  })

  it('advances the flow base across zero-height markers (regression: stale spacer base)', () => {
    const kids = [
      kid({ html: '<p id="p1"></p>', vTop: 1000, vBottom: 2000 }),
      kid({ html: '<span id="z"></span>', vTop: 3000, vBottom: 3000, zero: true }),
      kid({ html: '<p id="p2"></p>', vTop: 4000, vBottom: 5000 }),
      kid({ html: '<p id="b"></p>', vTop: 9000, vBottom: 9500, mt: 20 }),
    ]
    const out = prunedCloneHtml(kids, FROM, TO)
    // marker is always kept even though it sits outside the window
    expect(out).toContain('id="z"')
    expect(out).not.toContain('id="p1"')
    expect(out).not.toContain('id="p2"')
    // spacer1 places the marker at 3000; spacer2 must start from the marker's
    // flow position (3000), not from the pre-marker base — the buggy stale
    // base would re-add the 3000px already consumed and shift B a page down
    expect(spacerHeights(out)).toEqual([3000, 9000 - 3000])
  })
})

describe('prunedCloneHtml next to a pruned run', () => {
  it('keeps far neighbours only when something may reach out of them', () => {
    const at = { vTop: 8500, vBottom: 8600 }
    const out = prunedCloneHtml(
      [
        kid({ html: '<p id="boxed"></p>', ...at }),
        kid({ html: '<p id="text"></p>', ...at, plain: true }),
        kid({ html: '<p id="near"></p>', vTop: 9800, vBottom: 9900, plain: true }),
      ],
      FROM,
      TO,
    )
    expect(out).toContain('id="boxed"')
    expect(out).not.toContain('id="text"')
    expect(out).toContain('id="near"')
  })

  it('pins the margins measured beside the neighbours a spacer replaces', () => {
    // contextual spacing zeroed these margins through sibling selectors
    const out = prunedCloneHtml(
      [
        kid({ html: '<p id="a" style="color: red;">x</p>', vTop: 8100, vBottom: 8200, mb: 4 }),
        kid({ html: '<p id="gone"></p>', vTop: 13500, vBottom: 14000 }),
        kid({ html: '<p id="b">y</p>', vTop: 8500, vBottom: 8600 }),
        kid({ html: '<p id="c">z</p>', vTop: 8600, vBottom: 8700, mt: 9 }),
      ],
      FROM,
      TO,
    )
    expect(out).toContain('<p id="a" style="color: red;margin-bottom:4px !important;">x</p>')
    expect(out).toContain('<p id="b" style="margin-top:0px !important;">y</p>')
    expect(out).toContain('<p id="c">z</p>')
  })

  it('places the block after a marker itself: margins collapse through the marker', () => {
    // canvas: 13px after the pruned block and 32px before B collapse to 32 around
    // the section mark, which sits 13px below the pruned block
    const out = prunedCloneHtml(
      [
        kid({ html: '<p id="gone"></p>', vTop: 4000, vBottom: 8087, plain: true }),
        kid({ html: '<div id="mark"></div>', vTop: 9700, vBottom: 9700, zero: true }),
        kid({ html: '<p id="b"></p>', vTop: 9719, vBottom: 9800, mt: 32 }),
        kid({ html: '<p id="c"></p>', vTop: 9800, vBottom: 9900, mt: 5 }),
      ],
      FROM,
      TO,
    )
    expect(spacerHeights(out)).toEqual([9700, 19])
    expect(out).toContain('<p id="b" style="margin-top:0px !important;">')
    expect(out).toContain('<p id="c">')
  })

  it('pulls a block up that overlaps the one before the pruned run', () => {
    const out = prunedCloneHtml(
      [
        kid({ html: '<p id="a"></p>', vTop: 9000, vBottom: 9600 }),
        kid({ html: '<p id="gone"></p>', vTop: 20000, vBottom: 20100 }),
        kid({ html: '<p id="b"></p>', vTop: 9590, vBottom: 9700, mt: -10 }),
      ],
      FROM,
      TO,
    )
    expect(spacerHeights(out)).toEqual([0])
    expect(out).toContain('<p id="b" style="margin-top:-10px !important;">')
  })

  it('does not start a spacer below a float, which advances no flow', () => {
    const out = prunedCloneHtml(
      [
        kid({ html: '<div id="f"></div>', vTop: 8100, vBottom: 8900, floated: true }),
        kid({ html: '<p id="gone"></p>', vTop: 13500, vBottom: 14000 }),
        kid({ html: '<p id="a"></p>', vTop: 8300, vBottom: 8400 }),
      ],
      FROM,
      TO,
    )
    expect(spacerHeights(out)).toEqual([8300])
  })
})

describe('prunedRowsHtml', () => {
  const group = (i: number, over: Partial<CloneRowGroup> = {}): CloneRowGroup => ({
    html: [`<tr id="r${i}"></tr>`],
    vTop: i * 100,
    vBottom: (i + 1) * 100,
    firstHeight: 100,
    plain: true,
    keep: i === 0,
    ...over,
  })
  const table = (groups: CloneRowGroup[]) => ({
    pre: '<table><tbody>',
    post: '</tbody></table>',
    cols: 2,
    groups,
  })
  const rowsOf = (html: string) =>
    [
      ...html.matchAll(/<tr (?:id="(r\d+)"|class="pv-prune-spacer" style="height:([\d.]+)px")/g),
    ].map((m) => m[1] ?? Math.round(Number(m[2])))

  it('keeps the window and the first row, at their measured positions', () => {
    const t = table(Array.from({ length: 40 }, (_, i) => group(i)))
    // window 2000..3000 with 300 px of slack keeps rows 17..32
    const rows = rowsOf(prunedRowsHtml(t, 2000, 3000))
    expect(rows[0]).toBe('r0')
    // 16 pruned rows: two spacers, so the banding parity holds
    expect(rows.slice(1, 4)).toEqual([800, 800, 'r17'])
    expect(rows.slice(-2)).toEqual(['r32', 700])
  })

  it('pins the height of the row after a spacer', () => {
    const t = table(Array.from({ length: 40 }, (_, i) => group(i)))
    expect(prunedRowsHtml(t, 2000, 3000)).toMatch(/<tr id="r17" style="height:100(\.\d+)?px;">/)
  })

  it('returns the whole table when the window covers it', () => {
    const t = table([group(0), group(1)])
    expect(prunedRowsHtml(t, 0, 1000)).toBe(
      '<table><tbody><tr id="r0"></tr><tr id="r1"></tr></tbody></table>',
    )
  })

  it('keeps far rows whose boxes may reach the page', () => {
    const t = table(Array.from({ length: 40 }, (_, i) => group(i, { plain: i !== 10 })))
    expect(rowsOf(prunedRowsHtml(t, 2000, 3000))).toContain('r10')
  })
})

describe('addCloneStyle', () => {
  it('keeps the attributes and content of the block', () => {
    expect(addCloneStyle('<td data-x="a>b" hidden><p></p></td>', 'top:0;')).toBe(
      '<td data-x="a>b" hidden style="top:0;"><p></p></td>',
    )
    expect(addCloneStyle('<p style="color: red">x</p>', 'top:0;')).toBe(
      '<p style="color: red;top:0;">x</p>',
    )
    expect(addCloneStyle('<p data-style="Body">x</p>', 'top:0;')).toBe(
      '<p data-style="Body" style="top:0;">x</p>',
    )
  })
})

describe('orderedCounterValues', () => {
  it('counts the unnumbered ordered items and restarts after another block', () => {
    const li = { ordered: true, marker: false }
    const p = { ordered: false, marker: false }
    expect(orderedCounterValues([li, li, p, li, li, p])).toEqual([1, 2, null, 1, 2, null])
    expect(orderedCounterValues([p, li, { ordered: true, marker: true }, li])).toEqual([
      null,
      1,
      null,
      2,
    ])
  })
})

describe('shouldPruneClones', () => {
  it('keeps full clones for a short document', () => {
    expect(shouldPruneClones(6, 1_500)).toBe(false)
  })

  it('prunes the 50-page text document that took 7.5 GB as full clones', () => {
    expect(shouldPruneClones(50, 14_600)).toBe(true)
  })

  it('prunes a page-heavy document whose few blocks carry a huge DOM', () => {
    expect(shouldPruneClones(112, 87_039)).toBe(true)
  })
})
