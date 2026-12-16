import { PrivateGitHubProvider } from 'electron-updater/out/providers/PrivateGitHubProvider'
import { describe, expect, it, vi } from 'vitest'
import {
  chooseRecentVersions,
  isForwardProductUpdate,
  validatePinnedVersion,
} from '../src/main/update-version-catalog'
import { pinnedVersionProvider } from '../src/main/update-pinned-provider'

const target = { platform: 'win32', arch: 'x64', appImage: false } as const
const asset = (name: string, id: number, state = 'uploaded') => ({ name, id, state })
const release = (version: string, extra: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  published_at: '2026-11-19T03:00:00Z',
  assets: [asset('latest.yml', 101), asset(`tandem-office-Setup-${version}.exe`, 102)],
  ...extra,
})

describe('recent installable versions', () => {
  it('keeps the first five Windows releases with both complete assets on the stable channel', () => {
    const releases = [
      release('9.9.9'),
      release('2.0.1.0', { draft: true }),
      release('2.0.0.0-beta.1', { prerelease: true }),
      release('1.9.0.0', { assets: [asset('latest.yml', 101)] }),
      release('1.8.0.0', {
        assets: [asset('latest.yml', 101), asset('tandem-office-Setup-1.8.0.0.exe', 102, 'new')],
      }),
      release('1.7.0.0'),
      release('1.7.0.0'),
      release('1.6.0.0'),
      release('1.5.0.0'),
      release('1.4.0.0'),
      release('1.3.0.0'),
      release('1.2.0.0'),
    ]
    expect(chooseRecentVersions(releases, 'stable', target).map(({ version }) => version)).toEqual([
      '1.7.0.0',
      '1.6.0.0',
      '1.5.0.0',
      '1.4.0.0',
      '1.3.0.0',
    ])
    expect(chooseRecentVersions(releases, 'beta', target)[0]?.version).toBe('2.0.0.0-beta.1')
  })

  it.each(['0.14.1.0', '0.14.1.0-1', '0.14.1.0-2'])(
    'installs stable product release %s using its separate updater version',
    (version) => {
      const [candidate] = chooseRecentVersions([release(version)], 'stable', target)
      expect(candidate?.version).toBe(version)
      const file = { url: candidate!.installer.name, sha512: Buffer.alloc(64).toString('base64') }
      const feed = { version: '0.15.24', releaseName: version, files: [file], releaseDate: '' }
      expect(validatePinnedVersion(candidate!, feed)).toBe(file)
      expect(() =>
        validatePinnedVersion(candidate!, { ...feed, releaseName: '0.14.2.0' }),
      ).toThrow()
    },
  )

  it('matches the installed platform and uses its existing manual install path', () => {
    const releases = [
      release('1.7.0.0'),
      release('1.6.0.0', { assets: [asset('tandem-office-1.6.0.0-arm64.dmg', 202)] }),
      release('1.5.0.0', { assets: [asset('tandem-office-1.5.0.0-x64.dmg', 302)] }),
      release('1.4.0.0', { assets: [asset('tandem-office_1.4.0.0_amd64.deb', 402)] }),
    ]
    expect(
      chooseRecentVersions(releases, 'stable', { ...target, platform: 'darwin', arch: 'arm64' }),
    ).toMatchObject([{ version: '1.6.0.0', install: 'manual' }])
    expect(
      chooseRecentVersions(releases, 'stable', { ...target, platform: 'linux' }),
    ).toMatchObject([{ version: '1.4.0.0', install: 'manual' }])
    expect(
      chooseRecentVersions(releases, 'stable', { ...target, platform: 'linux', appImage: true }),
    ).toEqual([])
  })

  it('pins the feed to the selected tag and the exact installer hash and filename', () => {
    const [candidate] = chooseRecentVersions([release('1.5.0.0')], 'stable', target)
    const sha512 = Buffer.alloc(64, 25).toString('base64')
    const file = { url: 'tandem-office-Setup-1.5.0.0.exe', sha512, size: 100 }
    const info = {
      version: '0.15.24',
      releaseName: '1.5.0.0',
      files: [file],
      releaseDate: '2026-11-19',
    }
    expect(validatePinnedVersion(candidate!, info)).toEqual(file)
    expect(() => validatePinnedVersion(candidate!, { ...info, releaseName: '1.7.0.0' })).toThrow()
    expect(() =>
      validatePinnedVersion(candidate!, {
        ...info,
        files: [{ ...file, url: 'https://other.example/installer.exe' }],
      }),
    ).toThrow()
    expect(() =>
      validatePinnedVersion(candidate!, { ...info, files: [{ ...file, sha512: '' }] }),
    ).toThrow()
  })
})

it('reads and resolves only the selected GitHub assets through the updater provider', async () => {
  const [candidate] = chooseRecentVersions([release('1.5.0.0')], 'stable', target)
  const sha512 = Buffer.alloc(64, 25).toString('base64')
  const request = vi.fn(
    async () => `releaseName: 1.5.0.0
version: 0.15.24
files:
  - url: tandem-office-Setup-1.5.0.0.exe
    sha512: ${sha512}
    size: 100
`,
  )
  const Provider = pinnedVersionProvider(candidate!, 'test-token')
  const provider = new Provider(undefined, {} as never, {
    platform: 'win32',
    isUseMultipleRangeRequest: true,
    executor: { request } as never,
  })
  const info = await provider.getLatestVersion()
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      hostname: 'api.github.com',
      path: expect.stringMatching(/\/releases\/assets\/101$/),
      redirect: 'manual',
      headers: expect.objectContaining({
        accept: 'application/octet-stream',
        authorization: 'token test-token',
      }),
    }),
    undefined,
  )
  const [{ url, info: installer }] = provider.resolveFiles(info)
  expect(url.origin).toBe('https://api.github.com')
  expect(url.pathname).toMatch(/\/releases\/assets\/102$/)
  expect(installer.sha512).toBe(sha512)
  expect(provider.isUseMultipleRangeRequest).toBe(false)
})

it('reads the migration installer with the private GitHub provider used by legacy clients', async () => {
  const version = '0.14.1.0-1'
  const installer = `tandem-office-Setup-${version}.exe`
  const assets = ['latest.yml', installer].map((name, i) => ({
    name,
    url: `https://api.github.com/repos/dorian-kwon/tandem-office/releases/assets/${100 + i}`,
  }))
  const request = vi
    .fn()
    .mockResolvedValueOnce(JSON.stringify({ tag_name: `v${version}`, assets }))
    .mockResolvedValueOnce(
      `version: 0.15.24\nreleaseName: ${version}\nfiles:\n  - url: ${installer}\n    sha512: ${Buffer.alloc(64).toString('base64')}\n`,
    )
  const provider = new PrivateGitHubProvider(
    { provider: 'github', owner: 'dorian-kwon', repo: 'tandem-office' },
    { allowPrerelease: false } as never,
    'test-token',
    { platform: 'win32', isUseMultipleRangeRequest: false, executor: { request } as never },
  )
  const info = await provider.getLatestVersion()
  expect(info.version).toBe('0.15.24')
  expect(info.releaseName).toBe(version)
  expect(provider.resolveFiles(info)[0].url.href).toBe(assets[1].url)
})

it('orders revisions numerically and prevents automatic rollback after migration', () => {
  const ascending = ['0.14.1.0', '0.14.1.0-2', '0.14.1.0-10-beta.1', '0.14.1.0-10', '0.14.2.0']
  for (const [i, version] of ascending.entries()) {
    expect(isForwardProductUpdate(version, '0.15.23')).toBe(false)
    for (const [j, offered] of ascending.entries()) {
      expect(isForwardProductUpdate(version, offered)).toBe(j > i)
    }
  }
  expect(
    chooseRecentVersions(
      ascending.map((v) => release(v, { prerelease: v.includes('-beta.') })),
      'beta',
      target,
    ).map((r) => r.version),
  ).toEqual(ascending.reverse())
})
