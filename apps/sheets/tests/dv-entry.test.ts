// @vitest-environment jsdom
// Entries typed into cells under rules written the way Excel writes them,
// judged by the real desktop Univer with the app's entry check installed.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { buildExcelDvFixture } from './dv-excel-fixture'
import { bootDvHarness, readFixture, type DvHarness } from './dv-univer-harness'

vi.hoisted(() => {
  // Univer's validation UI draws its icons with Path2D at import time.
  Object.assign(globalThis, { Path2D: class {} })
})

let directory: string
let harness: DvHarness

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dv-entry-'))
  const path = join(directory, 'excel.xlsx')
  await writeFile(path, await buildExcelDvFixture())
  const { home, lists } = await readFixture(path)
  harness = await bootDvHarness(home, lists)
}, 180_000)

afterAll(async () => {
  harness?.dispose()
  if (directory) await rm(directory, { recursive: true, force: true })
})

/// The next free row per column; the rules cover rows 1..20 and row 3 holds
/// the file's own value.
const nextRow = new Map<string, number>()
/** Commits `text` into a fresh row of the rule's column. */
async function enter(column: string, text: string, numberFormat?: string): Promise<boolean> {
  const row = (nextRow.get(column) ?? 5) + 1
  nextRow.set(column, row)
  return harness.commit(`${column}${row}`, text, numberFormat)
}

describe('entries under rules Excel wrote without errorStyle and operator', () => {
  it('a value already in the file stays as it is', () => {
    expect(harness.value('A3')).toBe(999)
  })

  it('whole number 1..10 refuses 999 and text, accepts 5, blanks and formulas', async () => {
    expect(await enter('A', '5')).toBe(true)
    expect(await enter('A', '999')).toBe(false)
    expect(harness.rejected.at(-1)).toBe('Value must be between 1 and 10')
    expect(await enter('A', 'abc')).toBe(false)
    expect(await enter('A', '')).toBe(true)
    expect(await enter('A', '=1+1')).toBe(true)
    // Ignore blank off: a formula is still judged by its result, as Excel does.
    expect(await enter('B', '=1+1')).toBe(true)
    expect(await enter('B', '999')).toBe(false)
  })

  it('decimal, text length and date rules refuse values out of range', async () => {
    expect(await enter('C', '50%')).toBe(true)
    expect(await enter('C', '2')).toBe(false)
    expect(await enter('E', 'abc')).toBe(true)
    expect(await enter('E', 'abcdefghi')).toBe(false)
    expect(await enter('D', '2024-05-05')).toBe(true)
    expect(await enter('D', '2030-05-05')).toBe(false)
    expect(await enter('D', 'hello')).toBe(false)
  })

  it('a date in range is accepted whatever the cell shows', async () => {
    expect(await enter('D', '2024-05-05', 'yyyy"년" m"월" d"일"')).toBe(true)
    expect(await enter('D', '45300')).toBe(true)
  })

  it('lists match like Excel: text without case, numbers by value', async () => {
    expect(await enter('F', 'Yes')).toBe(true)
    expect(await enter('F', 'yes')).toBe(true)
    expect(await enter('F', '10%')).toBe(true)
    expect(await enter('F', 'Maybe')).toBe(false)
    expect(await enter('G', 'apple')).toBe(true)
    expect(await enter('G', '50%')).toBe(true)
    expect(await enter('G', '45292')).toBe(true)
    expect(await enter('G', 'Kiwi')).toBe(false)
    expect(await enter('H', 'red')).toBe(true)
    expect(await enter('H', 'Purple')).toBe(false)
  })

  it('a list source that is not resident yet refuses nothing', async () => {
    const flags = harness.state.flags as { preloadComplete: boolean }
    flags.preloadComplete = false
    try {
      expect(await enter('H', 'Purple')).toBe(true)
    } finally {
      flags.preloadComplete = true
    }
  })

  it('rules Excel does not enforce, or this app cannot judge, refuse nothing new', async () => {
    expect(await enter('J', '999')).toBe(true) // error alert off
    expect(await enter('L', '999')).toBe(true) // warning style
    expect(await enter('I', 'a')).toBe(true) // custom formula
    expect(await enter('K', '23:00')).toBe(true) // time
    expect(await enter('M', '999')).toBe(true) // bounds from cells
    expect(await enter('O', 'Kiwi')).toBe(true) // named source
  })

  it('an explicit stop keeps refusing, as before', async () => {
    expect(await enter('N', '999')).toBe(false)
    expect(await enter('N', '7')).toBe(true)
  })
})
