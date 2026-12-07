/**
 * Saving promotes a same-directory temp file over the target with rename.
 * Windows AV/indexer/cloud-sync locks make that rename fail transiently with
 * EPERM/EACCES/EBUSY (user report: "EPERM: operation not permitted, rename
 * .tmp.xlsx → …"), so the promotion retries, falls back to an in-place copy,
 * and surfaces a stable, localizable message when the target stays locked.
 */
import { constants } from 'node:fs'
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { promoteFileAtomically } from '@genoffice/xlsx-gateway/gateway/xlsx-package-io'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    copyFile: vi.fn(actual.copyFile),
    open: vi.fn(actual.open),
    rename: vi.fn(actual.rename),
  }
})
const copyFileMock = vi.mocked(copyFile)
const openMock = vi.mocked(open)
const renameMock = vi.mocked(rename)

const scratches: string[] = []
const actualCopyFile = copyFileMock.getMockImplementation()!
const actualOpen = openMock.getMockImplementation()!
const actualRename = renameMock.getMockImplementation()!
const platform = process.platform

const busy = () => Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })

/** Directory chmod does not prevent rename on Windows or when running as root. */
function blockRename(temporary: string, target: string): void {
  renameMock.mockImplementation(async (from, to) => {
    if (String(from) === temporary && String(to) === target) throw busy()
    return actualRename(from, to)
  })
}

async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'genoffice-promote-test-'))
  scratches.push(dir)
  return dir
}

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: platform })
  copyFileMock.mockReset()
  copyFileMock.mockImplementation(actualCopyFile)
  openMock.mockReset()
  openMock.mockImplementation(actualOpen)
  renameMock.mockReset()
  renameMock.mockImplementation(actualRename)
  for (const dir of scratches.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('promoteFileAtomically', () => {
  it('replaces the target and removes the temp file', async () => {
    const dir = await scratchDir()
    const temporary = join(dir, '.new.tmp.xlsx')
    const target = join(dir, 'book.xlsx')
    await writeFile(temporary, 'new-bytes')
    await writeFile(target, 'old-bytes')
    await promoteFileAtomically(temporary, target)
    expect(await readFile(target, 'utf8')).toBe('new-bytes')
    await expect(stat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('saves in place without exposing the target to libuv copy cleanup', async () => {
    const dir = await scratchDir()
    const locked = join(dir, 'locked')
    await mkdir(locked)
    const temporary = join(locked, '.new.tmp.xlsx')
    const target = join(locked, 'book.xlsx')
    await writeFile(temporary, 'new-bytes')
    await writeFile(target, 'old-bytes with a longer tail')
    blockRename(temporary, target)
    Object.defineProperty(process, 'platform', { value: 'linux' })
    openMock.mockImplementation(async (path, flags, mode) => {
      if (path !== target) return actualOpen(path, flags, mode)
      expect(flags).toBe(constants.O_WRONLY | constants.O_TRUNC)
      return actualOpen(path, platform === 'win32' ? 'w' : flags, mode)
    })
    copyFileMock.mockImplementation(async (src, dest, mode) => {
      if (String(dest) !== target) return actualCopyFile(src, dest, mode)
      await truncate(target)
      await unlink(target)
      throw Object.assign(new Error('ENOTSUP: fchmod'), { code: 'ENOTSUP' })
    })
    await promoteFileAtomically(temporary, target)
    expect(renameMock.mock.calls.length).toBeGreaterThan(1)
    expect(copyFileMock.mock.calls.some(([, dest]) => dest === target)).toBe(false)
    expect(await readFile(target, 'utf8')).toBe('new-bytes')
    await expect(stat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 15_000)

  it('reports a persistently locked target with a stable localizable message', async () => {
    const dir = await scratchDir()
    const locked = join(dir, 'locked')
    await mkdir(locked)
    const temporary = join(locked, '.new.tmp.xlsx')
    const target = join(locked, 'book.xlsx')
    await writeFile(temporary, 'new-bytes')
    await writeFile(target, 'old-bytes')
    blockRename(temporary, target)
    openMock.mockImplementation(async (path, flags, mode) => {
      if (path === target) throw busy()
      return actualOpen(path, flags, mode)
    })
    await expect(promoteFileAtomically(temporary, target)).rejects.toThrow(
      'The save target is locked by another program',
    )
    // the finished bytes survive the failure for the caller's cleanup/retry
    expect(await readFile(temporary, 'utf8')).toBe('new-bytes')
    expect(await readFile(target, 'utf8')).toBe('old-bytes')
    expect(openMock.mock.calls.filter(([path]) => path === target)).toHaveLength(1)
  }, 15_000)

  it('restores the original bytes after a partial in-place write', async () => {
    const dir = await scratchDir()
    const locked = join(dir, 'locked')
    await mkdir(locked)
    const temporary = join(locked, '.new.tmp.xlsx')
    const target = join(locked, 'book.xlsx')
    await writeFile(temporary, 'new-bytes')
    await writeFile(target, 'old-bytes')
    blockRename(temporary, target)
    let interrupted = false
    openMock.mockImplementation(async (path, flags, mode) => {
      const file = await actualOpen(path, flags, mode)
      if (path === target && !interrupted) {
        interrupted = true
        vi.spyOn(file, 'writeFile').mockImplementationOnce(async () => {
          await file.write('partial new bytes')
          throw busy()
        })
      }
      return file
    })
    await expect(promoteFileAtomically(temporary, target)).rejects.toThrow(
      'The save target is locked by another program',
    )
    expect(await readFile(target, 'utf8')).toBe('old-bytes')
    expect(await readFile(temporary, 'utf8')).toBe('new-bytes')
    const targetWrites = openMock.mock.calls.filter(([path]) => path === target)
    expect(targetWrites).toHaveLength(2)
    const expectedFlags = platform === 'win32' ? 'r+' : constants.O_WRONLY | constants.O_TRUNC
    expect(targetWrites.every(([, flags]) => flags === expectedFlags)).toBe(true)
  }, 15_000)

  it('names the surviving backup when the target cannot be restored either', async () => {
    const dir = await scratchDir()
    const locked = join(dir, 'locked')
    await mkdir(locked)
    const temporary = join(locked, '.new.tmp.xlsx')
    const target = join(locked, 'book.xlsx')
    await writeFile(temporary, 'new-bytes')
    await writeFile(target, 'old-bytes')
    blockRename(temporary, target)
    openMock.mockImplementation(async (path, flags, mode) => {
      const file = await actualOpen(path, flags, mode)
      if (path === target) {
        vi.spyOn(file, 'writeFile').mockImplementationOnce(async () => {
          await file.write('partial')
          throw busy()
        })
      }
      return file
    })
    copyFileMock.mockImplementation(async (src, dest, mode) => {
      if (dirname(String(dest)) === locked) throw busy()
      return actualCopyFile(src, dest, mode)
    })
    const failure = await promoteFileAtomically(temporary, target).catch((error: Error) => error)
    expect(failure?.message).toContain('preserved at: ')
    const survivor = failure!.message.split('preserved at: ')[1] ?? ''
    // The locked directory also refuses the recovered copy, so the tmp backup stays.
    expect(survivor.startsWith(tmpdir())).toBe(true)
    expect(basename(survivor)).toMatch(/^book\.recovered-[0-9a-f-]+\.xlsx$/)
    expect(await readFile(survivor, 'utf8')).toBe('old-bytes')
    expect(await readFile(target, 'utf8')).toBe('partial')
    expect(await readFile(temporary, 'utf8')).toBe('new-bytes')
    await rm(survivor, { force: true })
  }, 15_000)

  it('saves in place when the mount refuses overwrite-by-rename with EEXIST', async () => {
    const dir = await scratchDir()
    const temporary = join(dir, '.new.tmp.xlsx')
    const target = join(dir, 'book.xlsx')
    await writeFile(temporary, 'new-bytes')
    await writeFile(target, 'old-bytes with a longer tail')
    renameMock.mockRejectedValue(
      Object.assign(new Error('EEXIST: file exists'), { code: 'EEXIST' }),
    )

    await promoteFileAtomically(temporary, target)

    expect(renameMock).toHaveBeenCalledTimes(1)
    expect(await readFile(target, 'utf8')).toBe('new-bytes')
    await expect(stat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('propagates non-retryable errors untouched', async () => {
    const dir = await scratchDir()
    const temporary = join(dir, '.missing.tmp.xlsx')
    await expect(promoteFileAtomically(temporary, join(dir, 'book.xlsx'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
