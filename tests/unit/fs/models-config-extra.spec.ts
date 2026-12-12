/**
 * models.json 图像生成段自愈补充测试（src/main/fs/models-config.ts）
 * 覆盖既有 spec 未触达的 imageProviders 元素级过滤、imageProvider.models 过滤
 * 与 defaultImageModelId 归一分支（损坏形态不得让消费方抛英文 TypeError）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readModelsFile } from '../../../src/main/fs/models-config'
import { rmWithRetry } from '../../helpers/cleanup'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-models-config-extra-'))
  // readJson 损坏路径会 console.error 留痕；静音避免污染测试输出（回退行为经返回值断言）
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(dir)
})

async function writeModels(content: unknown): Promise<string> {
  const file = join(dir, 'models.json')
  await writeFile(file, JSON.stringify(content), 'utf-8')
  return file
}

describe('readModelsFile（图像生成段与默认图像模型）', () => {
  it('imageProviders 非数组时归一为空数组', async () => {
    const models = await readModelsFile(await writeModels({ providers: [], imageProviders: '不是数组' }))
    expect(models.imageProviders).toEqual([])
    const missing = await readModelsFile(await writeModels({ providers: [] }))
    expect(missing.imageProviders).toEqual([])
  })

  it('imageProviders 内损坏元素（null/标量）被过滤，合法条目保留', async () => {
    const models = await readModelsFile(await writeModels({
      providers: [],
      imageProviders: [null, 0, '坏条目', { id: 'img-p', api: 'openai-images' }],
    }))
    expect(models.imageProviders).toEqual([{ id: 'img-p', api: 'openai-images' }])
  })

  it('imageProvider.models 内损坏元素被过滤；无 models 键时不凭空添加', async () => {
    const models = await readModelsFile(await writeModels({
      providers: [],
      imageProviders: [
        { id: 'img-p', api: 'openai-images', models: [null, 'bad', { id: 'm-img' }] },
        { id: 'img-q', api: 'google-generative-ai' },
      ],
    }))
    expect(models.imageProviders?.[0].models).toEqual([{ id: 'm-img' }])
    expect(models.imageProviders?.[1].models).toBeUndefined()
  })

  it('defaultImageModelId 字符串与 null 原样保留；其他类型归一为 null', async () => {
    const kept = await readModelsFile(await writeModels({ providers: [], defaultImageModelId: 'p:m' }))
    expect(kept.defaultImageModelId).toBe('p:m')
    const explicitNull = await readModelsFile(await writeModels({ providers: [], defaultImageModelId: null }))
    expect(explicitNull.defaultImageModelId).toBeNull()
    const normalized = await readModelsFile(await writeModels({ providers: [], defaultImageModelId: 42 }))
    expect(normalized.defaultImageModelId).toBeNull()
  })
})
