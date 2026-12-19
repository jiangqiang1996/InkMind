// 内置工具（降得快 humanize_text / 朱雀检测 detect_ai_text）行为面单测。
//
// 通道形态：宿主自实现的官方工具（src/main/tools/**），不经 MCP 协议、不起子进程，
// 故直接驱动工具对象的 execute —— 网络面经 vi.stubGlobal('fetch') 桩，不触网。
//
// 覆盖：
// - 运行时配置：真源 constants builtinTools 段，工具名与声明 id 一一对应；
// - 降得快：切块按段落边界、参数归一（空文本/越界 level/非法 type 一律中文拒绝）、
//   逐块送改按原 joiner 拼接、HTTP 非 2xx 与输出超限的失败面；
// - 朱雀：切块记录原文区间、报告结构（overall/goal/files/逐段）、HTTP 失败按状态码提示、
//   空文本与超长文本的拒绝面；
// - 声明与密钥面：keyRef 前缀、状态清单（出厂缺省开启 + 未配置密钥）。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import { builtinToolKeyRef, builtinToolDefs, builtinToolStatuses } from '../../../src/main/tools/builtin-tools.js'
import {
  chunkHumanizeText as chunkHumanize,
  createHumanizeTextTool,
  normalizeHumanizeArgs,
  readHumanizeRuntimeConfig,
} from '../../../src/main/tools/humanize-text.js'
import {
  chunkDetectText as chunkDetect,
  createDetectAiTextTool,
  readDetectRuntimeConfig,
} from '../../../src/main/tools/detect-ai-text.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 构造一次成功响应的 fetch 桩（按调用序返回） */
function stubFetch(handler: (url: string, body: Record<string, unknown>) => string): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>
    return new Response(handler(String(_url), body), { status: 200 })
  }))
}

function stubHttp(status: number, text = ''): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(text, { status })))
}

type ToolLike = { execute: (args: unknown, exec?: unknown) => Promise<unknown> }

function asTool(value: unknown): ToolLike {
  return value as ToolLike
}

describe('内置工具声明面', () => {
  it('工具名即模型侧裸名（无 mcp__ 前缀）；writing_params 仅为配置项无工具名', () => {
    const defs = builtinToolDefs()
    expect(defs.map(def => def.id)).toEqual(['jiang_de_kuai', 'zhuque', 'writing_params'])
    expect(defs.map(def => def.toolName)).toEqual(['humanize_text', 'detect_ai_text', ''])
    expect(defs.find(def => def.id === 'writing_params')?.configOnly).toBe(true)
    for (const def of defs) expect(def.toolName).not.toContain('__')
  })

  it('keyRef 以常量前缀 + id 组名', () => {
    expect(builtinToolKeyRef('zhuque')).toBe(`${C().builtinTools.keyRefPrefix}zhuque`)
  })

  it('状态清单：出厂缺省开启、未配置密钥时 hasKey=false', async () => {
    const statuses = await builtinToolStatuses()
    expect(statuses.map(item => item.toolName)).toEqual(['humanize_text', 'detect_ai_text', ''])
    for (const status of statuses) {
      expect(status.enabled).toBe(status.id === 'writing_params' ? true : C().builtinTools.defaultEnabled)
      expect(status.hasKey).toBe(false)
    }
    expect(statuses.find(item => item.id === 'writing_params')?.variables).toEqual({
      chapterWords: C().writing.defaultChapterWords,
      episodeSeconds: C().writing.screenplay.defaultEpisodeSeconds,
      episodeWords: C().writing.screenplay.defaultEpisodeWords,
      sceneCount: C().writing.screenplay.defaultSceneCount,
      sceneSeconds: C().writing.screenplay.defaultSceneSeconds,
    })
  })
})

describe('humanize_text（降得快）', () => {
  it('切块按段落边界，超长单段按句末标点硬切', () => {
    const config = readHumanizeRuntimeConfig()
    const chunks = chunkHumanize('第一段。\n\n第二段。', { chunkMaxChars: 5, paragraphJoiner: '\n\n', sentenceEnd: '。' })
    expect(chunks.length).toBeGreaterThan(1)
    expect(config.chunkMaxChars).toBeGreaterThan(0)
  })

  it('参数归一：空文本 / 越界 level / 非法 type 一律中文拒绝', () => {
    const config = readHumanizeRuntimeConfig()
    expect(() => normalizeHumanizeArgs({ text: '  ' }, config)).toThrow(/text 不能为空/)
    expect(() => normalizeHumanizeArgs({ text: '正文', level: 99 }, config)).toThrow(/level 必须是/)
    expect(() => normalizeHumanizeArgs({ text: '正文', type: 'unknown' }, config)).toThrow(/type 必须是/)
    expect(normalizeHumanizeArgs({ text: '正文' }, config)).toMatchObject({ level: config.defaultLevel, type: config.textTypes[0] })
  })

  it('逐块送改按原 joiner 拼接（跨块接缝不叠加空行、段首缩进不丢）', async () => {
    const config = readHumanizeRuntimeConfig()
    // 多个短段累计超单块上限：段落边界断开，joiner 记原空行（接缝据此还原，不叠加空行）
    const paragraph = '字'.repeat(Math.floor(config.chunkMaxChars / 3))
    const seen: number[] = []
    stubFetch((_url, body) => { seen.push(String(body.text).length); return '改写后' })
    const output = await asTool(createHumanizeTextTool('sk-test')).execute({ text: [paragraph, paragraph, paragraph].join('\n\n') })
    expect(seen.length).toBe(2)
    expect(String(output)).toBe(`改写后${config.paragraphJoiner}改写后`)
  })

  it('HTTP 非 2xx 抛中文原因（含状态码）', async () => {
    stubHttp(401, 'unauthorized')
    await expect(asTool(createHumanizeTextTool('sk-test')).execute({ text: '正文' })).rejects.toThrow(/HTTP 401/)
  })

  it('输入超上限按中文拒绝（不触网）', async () => {
    const config = readHumanizeRuntimeConfig()
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(asTool(createHumanizeTextTool('sk-test')).execute({ text: '字'.repeat(config.maxInputChars + 1) }))
      .rejects.toThrow(/字符上限/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('detect_ai_text（朱雀检测）', () => {
  it('切块记录原文字符区间且块文本是原文切片', () => {
    const config = readDetectRuntimeConfig()
    const text = '第一段内容。\n\n第二段内容。'
    const chunks = chunkDetect(text, config)
    expect(chunks.length).toBeGreaterThan(0)
    for (const chunk of chunks) expect(text.slice(chunk.start, chunk.end)).toBe(chunk.text)
  })

  it('空文本按中文拒绝（不触网）', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(asTool(createDetectAiTextTool('sk-test')).execute({ text: '   ' })).rejects.toThrow(/text 不能为空/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('成功路径输出结构化报告：overall / goal / files 三段齐备', async () => {
    stubFetch(() => JSON.stringify({
      status: 'success',
      labels_ratio: { '0': 1, '1': 0, '2': 0 },
      softmax_confidence: 0.1,
      ratio_confidence: 0.2,
      segment_labels: [{ label: 0, conf: 0.1, text: '一段', position: [0, 2] }],
    }))
    const output = await asTool(createDetectAiTextTool('sk-test')).execute({ text: '一段人工写的正文。' })
    const report = JSON.parse(String(output)) as {
      overall: { available: boolean; ratios: { human: number; ai: number; suspect: number } }
      goal: { status: string; verdict: string; advice: string }
      files: Array<{ path: string; segments: unknown[] }>
    }
    expect(report.overall.available).toBe(true)
    expect(report.goal.status).toBe('ideal')
    expect(report.goal.verdict).toBe('完全达标')
    expect(report.files[0].path).toBeTruthy()
  })

  it('HTTP 非 2xx 按状态码提示并计入 failures（不抛异常）', async () => {
    stubHttp(429, 'rate limited')
    const output = await asTool(createDetectAiTextTool('sk-test')).execute({ text: '正文内容' })
    const report = JSON.parse(String(output)) as { failures: Array<{ error: string }>; goal: { status: string } }
    expect(report.failures[0].error).toContain('HTTP 429')
    expect(report.goal.status).toBe('unknown')
  })

  it('超长文本不出结论：按中文原因计入 failures 且判定 unknown（不触网）', async () => {
    const config = readDetectRuntimeConfig()
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const output = await asTool(createDetectAiTextTool('sk-test')).execute({ text: '字'.repeat(config.maxTextChars + 1) })
    const report = JSON.parse(String(output)) as { failures: Array<{ error: string }>; goal: { status: string } }
    expect(report.failures[0].error).toContain('字符上限')
    expect(report.goal.status).toBe('unknown')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
