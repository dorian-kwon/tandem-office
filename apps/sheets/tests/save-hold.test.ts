/**
 * Edits of several steps (AI, MCP, ribbon batches) and a save do not overlap:
 * the save waits for the ones under way, and the ones that come during a save
 * wait for its end in order, whatever the end is.
 */
import { describe, expect, it } from 'vitest'
import type { AgentSkill } from '@genoffice/agent-core'

import { createSaveGate } from '../src/renderer/save-scheduler'
import {
  closeSaveSucceeded,
  createSaveHold,
  editsWaitForSave,
  forDocument,
  saveUnderHold,
} from '../src/renderer/save-hold'

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function setup(commit: () => Promise<boolean> = async () => true) {
  const doc = { current: {} as object }
  const hold = createSaveHold({
    commitOpenCell: commit,
    document: () => doc.current,
    replacedMessage: () => 'another workbook',
  })
  return { doc, hold }
}

describe('createSaveHold', () => {
  it('runs edits at once when no save runs', () => {
    const { hold } = setup()
    const log: string[] = []
    void hold.run(() => log.push('edit'))
    expect(log).toEqual(['edit'])
  })

  it('keeps the order of the edits that wait, and runs them after the save', async () => {
    const { hold } = setup()
    const release = (await hold.hold())!
    const log: string[] = []
    const first = hold.run(() => log.push('first'))
    const second = hold.run(() => log.push('second'))
    await settle()
    expect(log).toEqual([])
    release()
    await Promise.all([first, second])
    expect(log).toEqual(['first', 'second'])
  })

  it('runs the edits that waited one after another, also when they await', async () => {
    const { hold } = setup()
    const release = (await hold.hold())!
    const log: string[] = []
    const batch = (name: string) => async () => {
      log.push(`${name} begins`)
      await new Promise((resolve) => setTimeout(resolve, 5))
      log.push(`${name} ends`)
    }
    const first = hold.run(batch('first'))
    const second = hold.run(batch('second'))
    release()
    await Promise.all([first, second])
    expect(log).toEqual(['first begins', 'first ends', 'second begins', 'second ends'])
  })

  it('an edit that waited can run nested edits without waiting for itself', async () => {
    const { hold } = setup()
    const release = (await hold.hold())!
    const log: string[] = []
    // like propose_operations (waits) -> autoApplySafePlan -> runUiOps
    const outer = hold.run(async () => {
      log.push('outer')
      await hold.run(async () => {
        log.push('inner')
        await hold.run(() => log.push('innermost'))
      })
    })
    // and another edit waiting behind it
    const behind = hold.run(() => log.push('behind'))
    release()
    await Promise.race([
      Promise.all([outer, behind]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('deadlock')), 2000)),
    ])
    expect(log).toEqual(['outer', 'inner', 'innermost', 'behind'])
    // and the next save is not stuck behind them
    ;(await hold.hold())!()
  })

  it('a save waits for the edits under way, nested ones included', async () => {
    const { hold } = setup()
    let finish = (): void => {}
    const inner = new Promise<void>((resolve) => {
      finish = resolve
    })
    const edits = hold.run(() => hold.run(() => inner))
    const holding = hold.hold()
    await settle()
    expect(hold.held()).toBe(false)
    finish()
    await edits
    const release = (await holding)!
    expect(hold.held()).toBe(true)
    release()
    expect(hold.held()).toBe(false)
  })

  it('edits that fail do not stop the save after them', async () => {
    const { hold } = setup()
    await expect(
      hold.run(() => {
        throw new Error('no')
      }),
    ).rejects.toThrow('no')
    ;(await hold.hold())!()
    expect(hold.held()).toBe(false)
  })

  it('a save after another one waits for it', async () => {
    const { hold } = setup()
    const first = (await hold.hold())!
    let second: (() => void) | null = null
    void hold.hold().then((release) => {
      second = release
    })
    await settle()
    expect(second).toBeNull()
    first()
    await settle()
    expect(second).not.toBeNull()
    expect(hold.held()).toBe(true)
    second!()
  })

  it.each([
    ['is refused', async (): Promise<boolean> => false],
    ['fails', async (): Promise<boolean> => Promise.reject(new Error('no'))],
  ])('holds nothing when the open cell %s', async (_how, commit) => {
    const { hold } = setup(commit)
    expect(await hold.hold()).toBeNull()
    expect(hold.held()).toBe(false)
  })

  it('edits meant for a workbook that was replaced meanwhile fail', async () => {
    const { doc, hold } = setup()
    const release = (await hold.hold())!
    const log: string[] = []
    const waiting = hold.run(() => log.push('edit'))
    const free = hold.free()
    doc.current = {}
    release()
    await expect(waiting).rejects.toThrow('another workbook')
    await expect(free).rejects.toThrow('another workbook')
    expect(log).toEqual([])
  })
})

describe('editsWaitForSave', () => {
  it('holds back the editing tools only', async () => {
    const { hold } = setup()
    const log: string[] = []
    const skill = {
      id: 'sheets',
      executeTool: (call: { name: string }) => {
        log.push(call.name)
        return { output: '', mutated: false, summary: '' }
      },
    } as unknown as AgentSkill
    const wrapped = editsWaitForSave(skill, new Set(['propose_operations']), hold)
    const release = (await hold.hold())!
    const edit = wrapped.executeTool({ id: '1', name: 'propose_operations', input: {} } as never)
    void wrapped.executeTool({ id: '2', name: 'read_range', input: {} } as never)
    expect(log).toEqual(['read_range'])
    release()
    await edit
    expect(log).toEqual(['read_range', 'propose_operations'])
  })
})

describe('forDocument', () => {
  it('a save that waited behind another runs only for the document it was asked for', async () => {
    const gate = createSaveGate()
    let document: object = {}
    let finish = (): void => {}
    const first = gate.run(
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve('first saved')
        }),
    )
    const wrote: string[] = []
    const second = gate.run(
      forDocument(
        () => document,
        () => 'refused',
        async () => {
          wrote.push('second')
          return 'second saved'
        },
      ),
    )
    await settle()
    document = {}
    finish()
    expect(await first).toBe('first saved')
    expect(await second).toBe('refused')
    expect(wrote).toEqual([])
  })
})

describe('saveUnderHold', () => {
  it('a save checks its document again once it holds the edits', async () => {
    const { doc, hold } = setup()
    let finishEdit = (): void => {}
    void hold.run(
      () =>
        new Promise<void>((resolve) => {
          finishEdit = resolve
        }),
    )
    const asked = doc.current
    const wrote: string[] = []
    const saving = saveUnderHold(
      hold,
      () => doc.current === asked,
      () => 'refused',
      () => 'failed',
      async () => {
        wrote.push('saved')
        return 'saved'
      },
    )
    await settle()
    // another workbook opens while the save waits for the edit
    doc.current = {}
    finishEdit()
    expect(await saving).toBe('refused')
    expect(wrote).toEqual([])
    expect(hold.held()).toBe(false)
  })

  it('lets the edits go when the save throws', async () => {
    const { hold } = setup()
    await expect(
      saveUnderHold(
        hold,
        () => true,
        () => 'refused',
        () => 'failed',
        async () => {
          throw new Error('disk')
        },
      ),
    ).rejects.toThrow('disk')
    expect(hold.held()).toBe(false)
  })
})

describe('closeSaveSucceeded', () => {
  it('only when the save wrote this document and left nothing unsaved', () => {
    expect(closeSaveSucceeded({ ok: true }, true, 0)).toBe(true)
    expect(closeSaveSucceeded({ ok: false }, true, 0)).toBe(false)
    expect(closeSaveSucceeded({ ok: true }, false, 0)).toBe(false)
    expect(closeSaveSucceeded({ ok: true }, true, 2)).toBe(false)
    // written, but a change made meanwhile was lost: the tab stays open with the notice
    expect(closeSaveSucceeded({ ok: true, lostChanges: true }, true, 0)).toBe(false)
  })
})
