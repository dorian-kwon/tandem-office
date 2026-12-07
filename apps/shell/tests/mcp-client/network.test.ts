import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it, vi } from 'vitest'
import { createMcpNetworkFetch } from '../../src/main/mcp-client/network'

it('connects a plain MCP name through its approved loopback address and preserves Host', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    req.once('data', (data: Buffer) => {
      res.end(JSON.stringify([req.headers.host, req.url, req.method, data.toString()]))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const { port } = server.address() as AddressInfo
    const electronFetch = vi.fn(async () => new Response(null, { status: 500 }))
    const resolveProxy = vi.fn(async () => 'DIRECT')
    const resolveHost = vi.fn(async () => ['127.0.0.1'])
    const request = createMcpNetworkFetch(electronFetch, resolveProxy, resolveHost)
    const url = `http://mcp.test:${port}/mcp?token=sample-value`
    const response = await request(url, { method: 'POST', body: 'hello' })
    expect(await response.json()).toEqual([
      `mcp.test:${port}`,
      '/mcp?token=sample-value',
      'POST',
      'hello',
    ])
    expect(resolveHost).toHaveBeenCalledExactlyOnceWith('mcp.test')
    expect(resolveProxy).toHaveBeenCalledOnce()
    expect(resolveProxy.mock.calls.flat().join()).not.toContain('sample-value')
    expect(electronFetch).not.toHaveBeenCalled()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }
})

it('refuses a plain MCP route that requires a system proxy', async () => {
  const electronFetch = vi.fn(async () => new Response('unexpected'))
  const request = createMcpNetworkFetch(electronFetch, async () => 'PROXY proxy.test:80; DIRECT')
  await expect(request('http://127.0.0.1:9/mcp')).rejects.toThrow('direct')
  expect(electronFetch).not.toHaveBeenCalled()
})

it('delegates HTTPS to the existing Electron fetch', async () => {
  const electronFetch = vi.fn(async () => new Response('secure'))
  const resolveProxy = vi.fn(async () => 'PROXY proxy.test:80')
  const request = createMcpNetworkFetch(electronFetch, resolveProxy)
  const url = 'https://mcp.test/mcp'
  expect(await (await request(url, { method: 'POST' })).text()).toBe('secure')
  expect(electronFetch).toHaveBeenCalledExactlyOnceWith(url, { method: 'POST' })
  expect(resolveProxy).not.toHaveBeenCalled()
})
