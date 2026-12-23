/**
 * 统一免密搜索 provider（src/main/agent/web-search-provider.ts）单元测试：
 * - 三个引擎的 HTML/JSON 纯解析函数（Bing、DuckDuckGo、SearXNG）与实体/跳转解包；
 * - 只向官方 dsh-web seam 注册一个搜索 provider（模型侧只有 web_search / web_fetch 两个基础工具）；
 * - 首选引擎无结果/失败时按回退链切换；空查询、取消与全链路失败的错误口径。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply,
  Config,
  createFreeWebSearchProvider,
  decodeHtmlEntities,
  parseBingHtml,
  parseDuckDuckGoHtml,
  parseSearxngJson,
} from '../../../src/main/agent/web-search-provider.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('搜索页解析（纯函数）', () => {
  it('Bing：提取标题/链接/摘要，解码实体并解开 /ck/a 跳转包装，去重', () => {
    const target = Buffer.from('https://example.com/article?x=1&y=2', 'utf8').toString('base64url')
    const html = `
      <li class="b_algo"><h2><a href="https://first.example/page">第一 &amp; 结果</a></h2>
        <div class="b_caption"><p class="b_lineclamp2">摘要&#0183;内容 &lt;ok&gt;</p></div></li>
      <li class="b_algo"><h2><a href="/ck/a?u=a1${target}">跳转结果</a></h2><p>跳转摘要</p></li>
      <li class="b_algo"><h2><a href="https://first.example/page">重复</a></h2><p>重复摘要</p></li>
      <li class="b_algo"><h2><a href="javascript:alert(1)">无效协议</a></h2></li>
    `
    const out = parseBingHtml(html)
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ url: 'https://first.example/page', title: '第一 & 结果' })
    expect(out[0].snippet).toContain('摘要')
    expect(out[1]).toMatchObject({ url: 'https://example.com/article?x=1&y=2', title: '跳转结果', snippet: '跳转摘要' })
    expect(decodeHtmlEntities('&nbsp;a&#x4e2d;&#25991;&quot;')).toBe(' a中文"')
  })

  it('DuckDuckGo：解开 uddg 参数并剔除站内链接', () => {
    const html = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://ddg-target.example/a')}">DDG 结果</a>
      <div class="result__snippet">DDG 摘要</div>
      <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">站内广告</a>
    `
    const out = parseDuckDuckGoHtml(html)
    expect(out).toEqual([{ url: 'https://ddg-target.example/a', title: 'DDG 结果', snippet: 'DDG 摘要' }])
  })

  it('DuckDuckGo：站内相对链接按 duckduckgo 域解析后剔除（不误当 bing.com 外链）', () => {
    const html = [
      '<a class="result__a" href="/l/?kh=-1">站内相对</a>',
      '<a class="result__a" href="//duckduckgo.com/about">站内绝对</a>',
    ].join('')
    expect(parseDuckDuckGoHtml(html)).toEqual([])
  })

  it('SearXNG：解析 JSON 结果并过滤无效条目', () => {
    const out = parseSearxngJson({
      results: [
        { url: 'https://s.example/1', title: 'S1', content: '摘要', publishedDate: '2026-01-01' },
        { url: 'ftp://bad', title: 'bad' },
        { url: 'https://s.example/1', title: 'dup' },
        null,
      ],
    })
    expect(out).toEqual([{ url: 'https://s.example/1', title: 'S1', snippet: '摘要', publishedAt: '2026-01-01' }])
    expect(parseSearxngJson({ results: 'x' })).toEqual([])
    expect(parseSearxngJson({ results: [{ url: 1, title: 'x' }, { url: 'https://s.example/2', title: 2 }] })).toEqual([])
  })

  it('边界：非法实体码点、空链接、畸形 URL 与结果上限截断', () => {
    expect(decodeHtmlEntities('&#x110000;&#999999999;')).toBe('')
    const html = [
      '<h2><a href=" ">空链接</a></h2>',
      '<h2><a href="http://[bad">畸形链接</a></h2>',
      ...Array.from({ length: 12 }, (_, i) => `<h2><a href="https://b.example/${i}">标题${i}</a></h2><p>摘要${i}</p>`),
    ].join('')
    expect(parseBingHtml(html)).toHaveLength(10)
  })

  it('DuckDuckGo：重复结果去重并在上限截断', () => {
    const links = [
      '<a class="result__a" href="https://ddg.example/same">重复</a>',
      '<a class="result__a" href="https://ddg.example/same">重复</a>',
      ...Array.from({ length: 12 }, (_, i) => `<a class="result__a" href="https://ddg.example/${i}">结果${i}</a>`),
    ].join('')
    const out = parseDuckDuckGoHtml(links)
    expect(out).toHaveLength(10)
    expect(out.filter(item => item.url === 'https://ddg.example/same')).toHaveLength(1)
  })

  it('SearXNG：结果超过上限时截断到 10 条', () => {
    const results = Array.from({ length: 12 }, (_, i) => ({ url: `https://s.example/${i}`, title: `S${i}` }))
    expect(parseSearxngJson({ results })).toHaveLength(10)
  })
})

describe('免密搜索 provider 回退与边界', () => {
  it('首选 SearXNG 无结果时回退 Bing；空查询直接返回空结果', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('searx.local')) return new Response(JSON.stringify({ results: [] }), { status: 200 })
      return new Response('<li class="b_algo"><h2><a href="https://fallback.example/">回退标题</a></h2><p>回退摘要</p></li>', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'searxng', searxngInstances: ['http://searx.local'] })
    expect(await provider.search({ query: '  ' })).toEqual({ sources: [], truncated: false })
    const result = await provider.search({ query: '测试', maxResults: 3 })
    expect(result.sources[0]).toMatchObject({ url: 'https://fallback.example/', title: '回退标题', snippet: '回退摘要' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('仅配置 searxngInstances（provider 保持默认 bing）时优先走 SearXNG', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes('searx.local')) {
        return new Response(JSON.stringify({ results: [{ url: 'https://searx.example/first', title: 'SearX 优先', content: '摘要' }] }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'bing', searxngInstances: ['http://searx.local'] })
    const result = await provider.search({ query: '测试' })
    expect(result.sources[0]).toMatchObject({ url: 'https://searx.example/first', title: 'SearX 优先' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('searx.local')
  })

  it('provider=searxng 但未配置实例：明确报配置错误且不发网络请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'searxng' })
    await expect(provider.search({ query: '测试' })).rejects.toThrow(/searxngInstances/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('Bing 失败回退 DuckDuckGo；全部引擎失败抛出聚合错误', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('bing.com')) return new Response('bad', { status: 503 })
      if (url.includes('duckduckgo.com')) return new Response('<a class="result__a" href="https://ddg.example/">DDG 命中</a>', { status: 200 })
      return new Response('fail', { status: 500 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'bing' })
    const ok = await provider.search({ query: '测试' })
    expect(ok.sources[0]).toMatchObject({ url: 'https://ddg.example/', title: 'DDG 命中' })

    fetchMock.mockRejectedValue(new Error('offline'))
    await expect(provider.search({ query: '测试' })).rejects.toThrow(/联网搜索失败/)
  })

  it('已取消的 signal 直接拒绝，不再发起请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'bing' })
    const controller = new AbortController()
    controller.abort(new Error('用户取消'))
    await expect(provider.search({ query: '测试' }, controller.signal)).rejects.toThrow('用户取消')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('首选 DuckDuckGo 无结果时回退 Bing；available 恒为真', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('duckduckgo.com')) return new Response('<html></html>', { status: 200 })
      return new Response('<li class="b_algo"><h2><a href="https://bing.example/">B 结果</a></h2><p>摘要</p></li>', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'ddg' })
    expect(provider.available()).toBe(true)
    const result = await provider.search({ query: '测试' })
    expect(result.sources[0]).toMatchObject({ url: 'https://bing.example/', title: 'B 结果' })
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('duckduckgo.com')
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('bing.com')
  })

  it('全部引擎均成功但零结果时返回空 sources，不抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html></html>', { status: 200 })))
    const provider = createFreeWebSearchProvider({ provider: 'bing' })
    await expect(provider.search({ query: '空结果' })).resolves.toEqual({ sources: [], truncated: false })
  })

  it('SearXNG 多实例：首个失败切到下一个，全部失败时聚合错误', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('bad.local')) return new Response('bad', { status: 500 })
      if (url.includes('good.local')) {
        return new Response(JSON.stringify({ results: [{ url: 'https://searx.example/1', title: 'SearX 命中', content: '摘要' }] }), { status: 200 })
      }
      return new Response('bing failed', { status: 503 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'searxng', searxngInstances: ['http://bad.local', 'http://good.local'] })
    const ok = await provider.search({ query: '测试' })
    expect(ok.sources[0]).toMatchObject({ url: 'https://searx.example/1', title: 'SearX 命中' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    fetchMock.mockReset()
    fetchMock.mockImplementation(async () => new Response('down', { status: 500 }))
    const failing = createFreeWebSearchProvider({ provider: 'searxng', searxngInstances: ['http://bad.local', 'http://bad2.local'] })
    await expect(failing.search({ query: '测试' })).rejects.toThrow(/联网搜索失败/)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('apply 向 ctx.web 注册 provider', () => {
    const registered: unknown[] = []
    apply(
      { web: { registerSearchProvider: (provider: unknown) => { registered.push(provider) } } } as never,
      { provider: 'bing' },
    )
    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({ id: 'ddg' })
  })

  it('未显式设 bingMarket 时按 lang 选择 Bing 市场与 Accept-Language', async () => {
    const fetchMock = vi.fn(async () => new Response('<html></html>', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'bing', lang: 'en' })
    await provider.search({ query: 'test' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain('mkt=en-US')
    expect(url).toContain('setlang=en')
    expect((init.headers as Record<string, string>)['accept-language']).toBe('en-US,en;q=0.9,en;q=0.8')

    // 显式 bingMarket 优先于 lang；未知 lang 回落 zh-CN
    fetchMock.mockClear()
    const explicit = createFreeWebSearchProvider({ provider: 'bing', bingMarket: 'ja-JP', lang: 'en' })
    await explicit.search({ query: 'test' })
    const explicitCalls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    expect(String(explicitCalls[0]?.[0])).toContain('mkt=ja-JP')
    fetchMock.mockClear()
    const fallback = createFreeWebSearchProvider({ provider: 'bing', lang: 'unknown' })
    await fallback.search({ query: 'test' })
    const fallbackCalls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    expect(String(fallbackCalls[0]?.[0])).toContain('mkt=zh-CN')
  })

  it('Config schema 不给 bingMarket 注入默认市场，lang 覆盖可被采用', () => {
    const parsed = Config({ lang: 'en' })
    expect(parsed.bingMarket).toBe('')
    expect(parsed.lang).toBe('en')
    const explicit = Config({ lang: 'en', bingMarket: 'de-DE' })
    expect(explicit.bingMarket).toBe('de-DE')
  })

  it('DuckDuckGo 同样按 lang 推导 Accept-Language', async () => {
    const fetchMock = vi.fn(async () => new Response('<html></html>', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = createFreeWebSearchProvider({ provider: 'ddg', lang: 'ja' })
    await provider.search({ query: 'test' })
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    const init = calls[0]![1]
    expect((init.headers as Record<string, string>)['accept-language']).toBe('ja-JP,ja;q=0.9,en;q=0.8')
  })
})
