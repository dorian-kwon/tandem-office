const SECRET_NAMES = new Set([
  'key',
  'apikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'secret',
  'clientsecret',
  'password',
  'passwd',
  'auth',
  'authorization',
  'sig',
  'signature',
  'credential',
  'credentials',
  'xamzcredential',
  'xamzsignature',
  'xamzsecuritytoken',
  'xgoogcredential',
  'xgoogsignature',
])

const maskFor = (index: number) => '__IEUM_MCP_SECRET_' + index + '__'
const refFor = (name: string, index: number) => JSON.stringify([name, index])

/** Change only secret values. Re-encoding the query can invalidate signed addresses. */
function mapSecretQuery(
  url: string,
  map: (value: string, name: string, index: number) => string | null,
): string {
  const hash = url.indexOf('#')
  const end = hash === -1 ? url.length : hash
  const start = url.indexOf('?')
  if (start === -1 || start >= end) return url
  const seen = new Map<string, number>()
  const parts = url
    .slice(start + 1, end)
    .split('&')
    .flatMap((part) => {
      const equals = part.indexOf('=')
      const key = equals === -1 ? part : part.slice(0, equals)
      const name = new URLSearchParams('&' + key.replace(/[\t\r\n]/g, '') + '=').keys().next().value
      if (!name || !SECRET_NAMES.has(name.toLowerCase().replace(/[-_]/g, ''))) return [part]

      const index = seen.get(name) ?? 0
      seen.set(name, index + 1)
      if (equals === -1 || equals === part.length - 1) return [part]
      const value = map(part.slice(equals + 1), name, index)
      return value === null ? [] : [part.slice(0, equals + 1) + value]
    })
  return url.slice(0, start) + (parts.length > 0 ? '?' + parts.join('&') : '') + url.slice(end)
}

export function hideMcpUrlSecrets(url: string): string {
  return mapSecretQuery(url, (_value, _name, index) => maskFor(index))
}

export function omitMcpUrlSecrets(url: string): string {
  return mapSecretQuery(url, () => null)
}

export function separateMcpUrlSecrets(
  url: string,
  previous?: { url: string; urlQuerySecrets?: Record<string, string> },
) {
  const origin = URL.parse(url)?.origin
  const held =
    previous && origin && origin !== 'null' && origin === URL.parse(previous.url)?.origin
      ? previous.urlQuerySecrets
      : undefined
  const urlQuerySecrets: Record<string, string> = {}
  const masked = mapSecretQuery(url, (value, name, index) => {
    const placeholder = /^__IEUM_MCP_SECRET_(\d+)__$/.exec(value)
    // Quote the raw value so a user-supplied sealed:v1: prefix cannot bypass encryption.
    const secret =
      placeholder && previous ? held?.[refFor(name, Number(placeholder[1]))] : JSON.stringify(value)
    if (secret === undefined) return ''
    urlQuerySecrets[refFor(name, index)] = secret
    return maskFor(index)
  })
  return { url: masked, urlQuerySecrets }
}

export function restoreMcpUrlSecrets(url: string, opened: Record<string, string> = {}): string {
  return mapSecretQuery(url, (value, name, index) => {
    if (value !== maskFor(index)) return value
    try {
      const plain: unknown = JSON.parse(opened[refFor(name, index)] ?? '')
      return typeof plain === 'string' && !/[&#]/.test(plain) ? plain : ''
    } catch {
      return ''
    }
  })
}
