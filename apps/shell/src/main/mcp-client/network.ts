import { request } from 'node:http'
import { isIP, type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import { checkResolvedServerAddress, systemResolver, type HostResolver } from './address'
import type { McpFetch } from './oauth'
import { hideMcpUrlSecrets } from './url-secrets'

/** Use the approved addresses even when Node retries with a different address family. */
function pinnedLookup(addresses: string[]): LookupFunction {
  const approved = addresses.map((address) => ({ address, family: isIP(address) }))
  return (_host, options, callback) => {
    const candidates = approved.filter(({ family }) => !options.family || options.family === family)
    if (options.all && candidates.length > 0) {
      callback(null, candidates)
    } else if (candidates[0]) {
      callback(null, candidates[0].address, candidates[0].family)
    } else {
      callback(new Error('No approved MCP address for this address family'), '')
    }
  }
}

async function requestPlainHttp(
  url: URL,
  init: RequestInit | undefined,
  addresses: string[],
): Promise<Response> {
  const outgoing = new Request(url, init)
  const body = outgoing.body ? Buffer.from(await outgoing.arrayBuffer()) : undefined
  outgoing.headers.delete('host')
  outgoing.headers.delete('proxy-authorization')
  outgoing.headers.set('accept-encoding', 'identity')
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        agent: false,
        lookup: pinnedLookup(addresses),
        method: outgoing.method,
        headers: Object.fromEntries(outgoing.headers),
        signal: outgoing.signal,
      },
      (incoming) => {
        const status = incoming.statusCode ?? 0
        try {
          const headers = new Headers()
          for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
            headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1])
          }
          const hasBody =
            outgoing.method !== 'HEAD' && status !== 204 && status !== 205 && status !== 304
          if (!hasBody) incoming.resume()
          const stream = hasBody
            ? (Readable.toWeb(incoming, {
                strategy: { size: (chunk: Uint8Array) => chunk.byteLength },
              }) as ReadableStream<Uint8Array>)
            : null
          resolve(
            new Response(stream, { status, statusText: incoming.statusMessage ?? '', headers }),
          )
        } catch (error) {
          incoming.destroy()
          reject(error)
        }
      },
    )
    req.once('error', reject)
    req.once('upgrade', (_response, socket) => {
      socket.destroy()
      reject(new Error('MCP HTTP upgrades are unsupported'))
    })
    req.end(body)
  })
}

export function createMcpNetworkFetch(
  fetch: McpFetch,
  resolveProxy: (url: string) => Promise<string>,
  resolve: HostResolver = systemResolver,
): McpFetch {
  return async (raw, init) => {
    const url = new URL(raw)
    if (url.protocol === 'https:') return fetch(raw, init)
    if (url.protocol !== 'http:') throw new Error('Unsupported MCP URL scheme')

    // A proxy can choose its own destination. Reject even a proxy with a DIRECT fallback.
    if ((await resolveProxy(hideMcpUrlSecrets(url.href))).trim() !== 'DIRECT') {
      throw new Error('Plain MCP HTTP requires a direct connection')
    }
    let addresses: string[] = []
    const checked = await checkResolvedServerAddress(url.href, async (host) => {
      addresses = await resolve(host)
      return addresses
    })
    if (!checked.ok) throw new Error('Plain MCP HTTP address refused')
    // For an IP literal Node connects to the checked literal without invoking lookup.
    return requestPlainHttp(url, init, addresses)
  }
}
