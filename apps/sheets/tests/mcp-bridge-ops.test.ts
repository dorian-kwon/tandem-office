/**
 * The MCP apply_ops boundary validates raw ops against the workbook DSL schema
 * (the same gate the built-in AI path applies). Without it, an op missing its
 * sheetId surfaces as a cryptic "Unknown sheet: undefined" from the planner
 * instead of naming the op and pointing at read_sheet.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { installSheetsMcpBridge, type McpSheetHandlers } from '../src/renderer/mcp-bridge'

type CommandListener = (message: {
  requestId: number
  command: string
  payload: Record<string, unknown>
}) => void

let commandListener: CommandListener | undefined
const reportMcpResult = vi.fn()

beforeEach(() => {
  commandListener = undefined
  reportMcpResult.mockReset()
  ;(globalThis as unknown as { window: unknown }).window = {
    desktopApi: {
      onMcpCommand: (listener: CommandListener) => {
        commandListener = listener
        return () => {}
      },
      reportMcpResult,
      signalMcpReady: () => {},
    },
  }
})

function bridgeWith(overrides: Partial<McpSheetHandlers> = {}): McpSheetHandlers {
  return {
    hasWorkbook: () => true,
    context: () => ({}),
    readCells: () => ({}),
    sheets: () => [{ id: 'sheet-1', name: 'Sheet1' }],
    focusSheet: () => {},
    applyOps: vi.fn().mockResolvedValue({ ok: true }),
    saveTo: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  }
}

async function applyOps(payload: Record<string, unknown>): Promise<void> {
  const uninstall = installSheetsMcpBridge(bridgeWith())
  commandListener!({ requestId: 1, command: 'apply_ops', payload })
  uninstall()
  await vi.waitFor(() => expect(reportMcpResult).toHaveBeenCalledTimes(1))
}

describe('mcp bridge apply_ops validation', () => {
  it('rejects an op missing sheetId with the op named and a read_sheet hint', async () => {
    await applyOps({ ops: [{ op: 'set_cell', address: 'A1', value: 'x' }] })
    const reply = reportMcpResult.mock.calls[0]![0] as { ok: boolean; error?: string }
    expect(reply.ok).toBe(false)
    expect(reply.error).toContain('operations[0] (set_cell)')
    expect(reply.error).toContain('none of the 1 operation(s) were applied')
    expect(reply.error).toContain('sheetId')
    expect(reply.error).toContain('read_sheet')
  })

  it('passes schema-valid ops through to the apply handler', async () => {
    const applyOpsFn = vi.fn().mockResolvedValue({ ok: true, applied: true })
    const uninstall = installSheetsMcpBridge(bridgeWith({ applyOps: applyOpsFn }))
    commandListener!({
      requestId: 2,
      command: 'apply_ops',
      payload: { ops: [{ op: 'set_cell', sheetId: 'sheet-1', address: 'A1', value: 'x' }] },
    })
    uninstall()
    await vi.waitFor(() => expect(reportMcpResult).toHaveBeenCalledTimes(1))
    expect(applyOpsFn).toHaveBeenCalledTimes(1)
    const reply = reportMcpResult.mock.calls[0]![0] as { ok: boolean }
    expect(reply.ok).toBe(true)
  })

  it('waits for a save before it resolves the sheet, and fails when the workbook is gone', async () => {
    let end: (error?: Error) => void = () => {}
    let saving: Promise<void> | undefined
    const save = (): void => {
      saving = new Promise((resolve, reject) => {
        end = (error) => {
          saving = undefined
          if (error) reject(error)
          else resolve()
        }
      })
    }
    let id = 'new-1'
    const applyOpsFn = vi.fn().mockResolvedValue({ ok: true })
    installSheetsMcpBridge(
      bridgeWith({
        editable: () => saving,
        sheets: () => [{ id, name: 'Added' }],
        applyOps: applyOpsFn,
      }),
    )
    const payload = { ops: [{ op: 'set_cell', sheet: 'Added', address: 'A1', value: 'x' }] }
    save()
    commandListener!({ requestId: 3, command: 'apply_ops', payload })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(applyOpsFn).not.toHaveBeenCalled()
    id = 'sheet-2'
    end()
    await vi.waitFor(() => expect(applyOpsFn).toHaveBeenCalledTimes(1))
    expect(applyOpsFn.mock.calls[0]![0]).toMatchObject([{ sheetId: 'sheet-2' }])
    save()
    commandListener!({ requestId: 4, command: 'apply_ops', payload })
    await new Promise((resolve) => setTimeout(resolve, 0))
    end(new Error('another workbook'))
    await vi.waitFor(() => expect(reportMcpResult).toHaveBeenCalledTimes(2))
    expect(reportMcpResult.mock.calls[1]![0]).toMatchObject({
      ok: false,
      error: 'another workbook',
    })
    expect(applyOpsFn).toHaveBeenCalledTimes(1)
  })
})

it('keeps queued MCP edits busy through apply and the final save response', async () => {
  let finishApply!: (value: unknown) => void
  let finishSave!: (value: { ok: boolean }) => void
  const apply = new Promise<unknown>((resolve) => {
    finishApply = resolve
  })
  const save = new Promise<{ ok: boolean }>((resolve) => {
    finishSave = resolve
  })
  const saveTo = vi.fn(() => save)
  const uninstall = installSheetsMcpBridge(bridgeWith({ applyOps: () => apply, saveTo }))
  commandListener!({
    requestId: 11,
    command: 'apply_ops',
    payload: {
      ops: [{ op: 'set_cell', sheetId: 'sheet-1', address: 'A1', value: 'x' }],
    },
  })
  commandListener!({ requestId: 12, command: 'save_sheet', payload: { path: '/tmp/sheet.xlsx' } })
  expect(window.__tandemEditorAiBusy).toBe(true)
  finishApply({ ok: true })
  await vi.waitFor(() => expect(saveTo).toHaveBeenCalledTimes(1))
  expect(window.__tandemEditorAiBusy).toBe(true)
  finishSave({ ok: true })
  await vi.waitFor(() => expect(window.__tandemEditorAiBusy).toBe(false))
  expect(reportMcpResult).toHaveBeenCalledTimes(2)
  uninstall()
})
