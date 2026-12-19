/**
 * 钉死 Lookup 与真实 Node HTTP 栈的契约测试（不走 node:http mock）：
 * Node 20+ 默认 autoSelectFamily 会以 options.all=true 调用自定义 lookup，回调必须是地址数组。
 * 此用例启动本机 HTTP 服务并用非解析域名 + createPinnedLookup 发起真实请求，若回调形态退回标量，
 * 请求会以 ERR_INVALID_IP_ADDRESS 失败。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, request, type Server } from 'node:http'
import { createPinnedLookup } from '../../../src/main/image/openai-image-fetch.js'

let server: Server | null = null

afterEach(async () => {
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = null
  }
})

describe('createPinnedLookup 真实 HTTP 请求', () => {
  it('Node autoSelectFamily（options.all=true）下完成请求并返回响应体', async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('pinned-ok')
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('测试服务未监听 TCP 端口')
    const port = address.port
    const body = await new Promise<string>((resolve, reject) => {
      const req = request({
        hostname: 'pinned.invalid',
        port,
        path: '/',
        method: 'GET',
        lookup: createPinnedLookup('127.0.0.1', 4),
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end()
    })
    expect(body).toBe('pinned-ok')
  })
})
