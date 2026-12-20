/**
 * models.json / model-bindings.json 解析单元测试（src/main/fs/models-config.ts）
 * 覆盖：文件缺失/JSON 损坏/顶层标量、null、数组等非法形态的自愈回退，
 * providers/models/bindings 元素级过滤（损坏元素不得让消费方抛英文 TypeError），
 * 合法文件字段并集原样透传。
 * 依赖链（json-ops → shared/app-config）无 electron 导入，直接以真实临时文件驱动。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readModelsFile, readBindingsFile } from '../../../src/main/fs/models-config'
import { rmWithRetry } from '../../helpers/cleanup'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-models-config-'))
  // readJson 损坏路径会 console.error 留痕；静音避免污染测试输出（回退行为经返回值断言）
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(dir)
})

/** 写入任意原始内容（含非法 JSON）作为待解析文件 */
async function writeRaw(name: string, content: string): Promise<string> {
  const file = join(dir, name)
  await writeFile(file, content, 'utf-8')
  return file
}

describe('readModelsFile', () => {
  it('文件缺失时回退空 providers 形状', async () => {
    await expect(readModelsFile(join(dir, '不存在的-models.json'))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
  })

  it('JSON 损坏时回退空 providers 形状', async () => {
    const file = await writeRaw('models.json', '{ 损坏的 json')
    await expect(readModelsFile(file)).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
  })

  it('顶层为合法 JSON 标量/null/数组时同样回退默认形状（不抛 TypeError）', async () => {
    // JSON.parse('123') 不抛错：标量上取 .providers 会抛英文 TypeError，对象形态守卫必须兜底
    await expect(readModelsFile(await writeRaw('scalar.json', '123'))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
    await expect(readModelsFile(await writeRaw('null.json', 'null'))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
    await expect(readModelsFile(await writeRaw('array.json', '[1,2,3]'))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
    await expect(readModelsFile(await writeRaw('str.json', '"text"'))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
  })

  it('providers 缺失或非数组时归一为空数组', async () => {
    await expect(readModelsFile(await writeRaw('empty-object.json', '{}'))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
    await expect(readModelsFile(await writeRaw('bad-providers.json', JSON.stringify({ providers: '不是数组' })))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
    await expect(readModelsFile(await writeRaw('null-providers.json', JSON.stringify({ providers: null })))).resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
  })

  it('providers 内损坏元素（null/标量）被过滤，合法条目保留', async () => {
    const file = await writeRaw('models.json', JSON.stringify({
      providers: [null, '坏条目', 42, { id: 'p1', name: '供应商一' }],
    }))
    const models = await readModelsFile(file)
    expect(models.providers).toEqual([{ id: 'p1', name: '供应商一' }])
  })

  it('provider.models 内损坏元素被过滤；无 models 键时不凭空添加', async () => {
    const file = await writeRaw('models.json', JSON.stringify({
      providers: [
        { id: 'p1', models: [null, 'bad', { id: 'm1', name: '模型一' }] },
        { id: 'p2' },
      ],
    }))
    const models = await readModelsFile(file)
    expect(models.providers[0].models).toEqual([{ id: 'm1', name: '模型一' }])
    expect(models.providers[1].models).toBeUndefined()
  })

  it('合法文件的字段并集原样透传（供应商与模型级可选字段不丢失）', async () => {
    const content = {
      providers: [{
        id: 'p1',
        name: '供应商',
        baseUrl: 'https://api.example.com/v1',
        api: 'openai-completions',
        headers: { 'X-Key': 'v' },
        compat: { thinkingFormat: 'x' },
        modelOverrides: { m1: { maxTokens: 4096 } },
        models: [{
          id: 'm1',
          label: '展示名',
          reasoning: true,
          reasoningEfforts: { high: 'xhigh' },
          thinkingLevel: 'high',
          contextWindow: 65536,
          maxTokens: 8192,
          headers: { A: 'B' },
        }],
      }],
    }
    const file = await writeRaw('models.json', JSON.stringify(content))
    await expect(readModelsFile(file)).resolves.toEqual({ ...content, imageProviders: [], defaultImageModelId: null })
  })
})

describe('readModelsFile strict（读-改-写路径防静默覆盖）', () => {
  it('缺失文件按空结构起步；合法结构正常返回', async () => {
    await expect(readModelsFile(join(dir, 'missing-strict.json'), { strict: true }))
      .resolves.toEqual({ providers: [], imageProviders: [], defaultImageModelId: null })
    const content = {
      providers: [{ id: 'p1', headers: { A: 'B' }, models: [{ id: 'm1' }] }],
      imageProviders: [{ id: 'img', api: 'openai-images', headers: { C: 'D' }, models: [{ id: 'im' }] }],
      defaultImageModelId: 'img:im',
    }
    const file = await writeRaw('strict-valid.json', JSON.stringify(content))
    await expect(readModelsFile(file, { strict: true })).resolves.toEqual({ ...content })
  })

  it('JSON 损坏/顶层非对象/字段结构损坏均抛错拒绝覆盖', async () => {
    await expect(readModelsFile(await writeRaw('strict-broken.json', '{ broken'), { strict: true })).rejects.toThrow('models.json 损坏或无法读取')
    for (const [name, value] of [
      ['strict-null.json', 'null'],
      ['strict-array.json', '[]'],
      ['strict-scalar.json', '42'],
      ['strict-providers.json', JSON.stringify({ providers: 'bad' })],
      ['strict-provider-elem.json', JSON.stringify({ providers: [null] })],
      ['strict-provider-array.json', JSON.stringify({ providers: [[]] })],
      ['strict-models.json', JSON.stringify({ providers: [{ id: 'p1', models: 'bad' }] })],
      ['strict-model-elem.json', JSON.stringify({ providers: [{ id: 'p1', models: [null] }] })],
      ['strict-headers.json', JSON.stringify({ providers: [{ id: 'p1', headers: [] }] })],
      ['strict-headers-value.json', JSON.stringify({ providers: [{ id: 'p1', headers: { A: 1 } }] })],
      ['strict-image-providers.json', JSON.stringify({ providers: [], imageProviders: {} })],
      ['strict-image-model.json', JSON.stringify({ providers: [], imageProviders: [{ id: 'i', models: [3] }] })],
      ['strict-image-headers.json', JSON.stringify({ providers: [], imageProviders: [{ id: 'i', headers: 'x' }] })],
      ['strict-default-image.json', JSON.stringify({ providers: [], defaultImageModelId: 7 })],
    ] as const) {
      await expect(readModelsFile(await writeRaw(name, value), { strict: true }), name).rejects.toThrow('models.json 结构损坏')
    }
  })
})

describe('readBindingsFile strict', () => {
  it('缺失/合法结构正常返回；结构损坏或 JSON 损坏抛错', async () => {
    await expect(readBindingsFile(join(dir, 'missing-bindings.json'), { strict: true }))
      .resolves.toEqual({ defaultModelId: null, bindings: [] })
    const valid = await writeRaw('strict-bindings-ok.json', JSON.stringify({
      defaultModelId: 'p1:m1', defaultThinkingLevel: 'high', bindings: [{ agentId: 'novel-writer', modelId: 'p1:m1' }],
    }))
    await expect(readBindingsFile(valid, { strict: true })).resolves.toEqual({
      defaultModelId: 'p1:m1', defaultThinkingLevel: 'high', bindings: [{ agentId: 'novel-writer', modelId: 'p1:m1' }],
    })
    await expect(readBindingsFile(await writeRaw('strict-bindings-broken.json', '{bad'), { strict: true }))
      .rejects.toThrow('model-bindings.json 损坏或无法读取')
    for (const [name, value] of [
      ['strict-bindings-null.json', 'null'],
      ['strict-bindings-array.json', '[]'],
      ['strict-bindings-default.json', JSON.stringify({ defaultModelId: 1 })],
      ['strict-bindings-list.json', JSON.stringify({ bindings: 'bad' })],
      ['strict-bindings-elem.json', JSON.stringify({ bindings: [null] })],
    ] as const) {
      await expect(readBindingsFile(await writeRaw(name, value), { strict: true }), name).rejects.toThrow('model-bindings.json 结构损坏')
    }
  })
})

describe('readBindingsFile', () => {
  it('文件缺失/损坏/顶层非法形态回退默认结构', async () => {
    await expect(readBindingsFile(join(dir, '不存在.json'))).resolves.toEqual({ defaultModelId: null, bindings: [] })
    await expect(readBindingsFile(await writeRaw('broken.json', ']]]'))).resolves.toEqual({ defaultModelId: null, bindings: [] })
    await expect(readBindingsFile(await writeRaw('scalar.json', '123'))).resolves.toEqual({ defaultModelId: null, bindings: [] })
    await expect(readBindingsFile(await writeRaw('array.json', '[]'))).resolves.toEqual({ defaultModelId: null, bindings: [] })
  })

  it('bindings 非数组时归一为空数组；null 元素被过滤', async () => {
    const notArray = await writeRaw('b1.json', JSON.stringify({ defaultModelId: 'm1', bindings: { a: 1 } }))
    await expect(readBindingsFile(notArray)).resolves.toEqual({ defaultModelId: 'm1', bindings: [] })

    const withNulls = await writeRaw('b2.json', JSON.stringify({
      defaultModelId: 'm1',
      bindings: [null, 'bad', { agentId: 'novel-writer', modelId: 'm1', thinkingLevel: 'high' }],
    }))
    await expect(readBindingsFile(withNulls)).resolves.toEqual({
      defaultModelId: 'm1',
      bindings: [{ agentId: 'novel-writer', modelId: 'm1', thinkingLevel: 'high' }],
    })
  })

  it('合法文件透传；解绑条目 modelId 为 null 是合法形态', async () => {
    const file = await writeRaw('bindings.json', JSON.stringify({
      defaultModelId: null,
      bindings: [{ agentId: 'novel-general', modelId: null }],
    }))
    await expect(readBindingsFile(file)).resolves.toEqual({
      defaultModelId: null,
      bindings: [{ agentId: 'novel-general', modelId: null }],
    })
  })
})
