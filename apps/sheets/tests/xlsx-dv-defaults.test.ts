// @vitest-environment jsdom
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import JSZip from 'jszip'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { applyCellEditsToXlsx } from '@genoffice/xlsx-gateway/gateway/xlsx-gateway'

import { collectDvStates } from '../src/renderer/univer-sync'
import { buildExcelDvFixture } from './dv-excel-fixture'
import { bootDvHarness, readFixture, type RangeResult } from './dv-univer-harness'

vi.hoisted(() => {
  // Univer's validation UI draws its icons with Path2D at import time.
  Object.assign(globalThis, { Path2D: class {} })
})

/// The saved validation sections (legacy, then x14) before this change.
const BEFORE_DEFAULTS = `<dataValidations count="14"><dataValidation type="whole" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="A1:A20"><formula1>1</formula1><formula2>10</formula2></dataValidation><dataValidation type="whole" showInputMessage="1" showErrorMessage="1" sqref="B1:B20"><formula1>1</formula1><formula2>10</formula2></dataValidation><dataValidation type="decimal" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="C1:C20"><formula1>0</formula1><formula2>1</formula2></dataValidation><dataValidation type="date" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="D1:D20"><formula1>45292</formula1><formula2>46022</formula2></dataValidation><dataValidation type="textLength" operator="lessThanOrEqual" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="E1:E20"><formula1>5</formula1></dataValidation><dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="F1:F20"><formula1>"Yes,No,10%"</formula1></dataValidation><dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="G1:G20"><formula1>$T$1:$T$5</formula1></dataValidation><dataValidation type="custom" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="I1:I20"><formula1>LEN(I1)&gt;2</formula1></dataValidation><dataValidation type="whole" allowBlank="1" showInputMessage="1" sqref="J1:J20"><formula1>1</formula1><formula2>10</formula2></dataValidation><dataValidation type="time" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="K1:K20"><formula1>0.25</formula1><formula2>0.75</formula2></dataValidation><dataValidation type="whole" allowBlank="1" showInputMessage="1" showErrorMessage="1" errorStyle="warning" sqref="L1:L20"><formula1>1</formula1><formula2>10</formula2></dataValidation><dataValidation type="whole" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="M1:M20"><formula1>$Z$1</formula1><formula2>$Z$2</formula2></dataValidation><dataValidation type="whole" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="N1:N20"><formula1>1</formula1><formula2>10</formula2></dataValidation><dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="O1:O20"><formula1>Fruit</formula1></dataValidation></dataValidations>
<x14:dataValidations xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main" count="1"><x14:dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1"><x14:formula1><xm:f>Lists!$A$1:$A$3</xm:f></x14:formula1><xm:sqref>H1:H20</xm:sqref></x14:dataValidation></x14:dataValidations>`

let directory: string
let home: RangeResult
let lists: RangeResult
let fixture: Buffer

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'xlsx-dv-defaults-'))
  fixture = await buildExcelDvFixture()
  const path = join(directory, 'excel.xlsx')
  await writeFile(path, fixture)
  ;({ home, lists } = await readFixture(path))
}, 120_000)

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
})

function ruleAt(column: string): RangeResult['dataValidations'][number] {
  const index = column.charCodeAt(0) - 65
  const rule = home.dataValidations.find((candidate) => candidate.ranges[0]?.startColumn === index)
  if (!rule) throw new Error(`no rule in column ${column}`)
  return rule
}

async function savedValidations(
  dvStates: Parameters<typeof applyCellEditsToXlsx>[8],
): Promise<string> {
  const mutation = await applyCellEditsToXlsx(fixture, [], [], [], undefined, [], [], [], dvStates)
  const zip = await JSZip.loadAsync(mutation.buffer)
  const xml = (await zip.file('xl/worksheets/sheet1.xml')?.async('text')) ?? ''
  const legacy = /<dataValidations\b[\s\S]*?<\/dataValidations>/.exec(xml)?.[0] ?? ''
  const x14 = /<x14:dataValidations\b[\s\S]*?<\/x14:dataValidations>/.exec(xml)?.[0] ?? ''
  return `${legacy}\n${x14}`
}

describe('validation rules as Excel writes them', () => {
  it('reach the renderer with the defaulted attributes absent, not empty', () => {
    expect(home.dataValidations).toHaveLength(15)
    const whole = ruleAt('A')
    expect(whole).toMatchObject({
      ruleType: 'whole',
      formulas: ['1', '10'],
      showErrorMessage: true,
    })
    expect('operator' in whole).toBe(false)
    expect('errorStyle' in whole).toBe(false)
    expect(ruleAt('N')).toMatchObject({ operator: 'between', errorStyle: 'stop' })
    expect(ruleAt('J').showErrorMessage).toBe(false)
  })

  it('save back unchanged when a dirty sheet rewrites them from the Univer model', async () => {
    const harness = await bootDvHarness(home, lists)
    try {
      const state = {
        ...harness.state,
        editJournal: { dvDirty: new Set(['sheet-1']), sheets: { removed: new Set<string>() } },
      }
      const collect = () =>
        collectDvStates(harness.runtime, state as never).map((sheet) => ({
          sheetName: 'Home',
          rules: sheet.rules,
        }))
      // What the code before the defaults wrote for the same rules (taken
      // from that run): each rule with the file's own attributes, in the
      // gateway's attribute order. Column N's explicit errorStyle="stop"
      // operator="between" were already left out then (the gateway writes
      // no default), and no rule gains either attribute now.
      const untouched = await savedValidations(collect())
      expect(untouched).toBe(BEFORE_DEFAULTS)
      expect(untouched).not.toContain('errorStyle="stop"')
      expect(untouched).not.toContain('operator="between"')
      // Rows inserted at the top: Univer moves the rules (it grows ranges
      // that start at the insertion row and shifts the custom formula, both
      // as before), and the moved rules still carry only the file's
      // attributes.
      harness.runtime.univerAPI
        .getActiveWorkbook()!
        .getSheetBySheetId('sheet-1')!
        .insertRowsBefore(0, 2)
      expect(await savedValidations(collect())).toBe(
        BEFORE_DEFAULTS.replaceAll('20"', '22"')
          .replaceAll('20<', '22<')
          .replace('LEN(I1)', 'LEN(I3)'),
      )
    } finally {
      harness.dispose()
    }
  }, 180_000)
})
