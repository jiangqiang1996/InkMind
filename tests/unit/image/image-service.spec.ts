/**
 * 17-image-generation 图片生成服务单元测试（image-service 纯函数与模型解析）
 *
 * 覆盖：
 * - applyTitleAuthor：书名/作者名模板替换、缺省/空白不追加
 * - buildImageFileName：{timestamp} 模板、多张序号后缀、mediaType → 扩展名映射与回退
 * - assertSafeOutputDir：路径遍历/绝对路径/盘符/.inkmind 拒绝，归一化口径
 * - resolveImageModelRef：缺省 defaultImageModelId、显式引用解析、失败中文错误（列出已配置模型）
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn(),
    decryptString: vi.fn()
  }
}))

// ai / @ai-sdk 两包仅为 generateImages 运行路径所需：本文件只测纯函数与解析，工厂置空避免加载真实 SDK
vi.mock('ai', () => ({ generateImage: vi.fn() }))
vi.mock('@ai-sdk/openai', () => ({ createOpenAI: vi.fn() }))
vi.mock('@ai-sdk/google', () => ({ createGoogleGenerativeAI: vi.fn() }))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(),
  readAppConfigStrict: vi.fn()
}))

import {
  applyTitleAuthor,
  buildImageFileName,
  assertSafeOutputDir,
  resolveImageModelRef
} from '../../../src/main/image/image-service.js'
import type { ModelsFile } from '../../../src/main/fs/models-config.js'
import { C } from '@shared/app-config'

describe('applyTitleAuthor', () => {
  it('无书名与作者名时原样返回提示词', () => {
    expect(applyTitleAuthor('一幅封面', undefined, undefined)).toBe('一幅封面')
  })

  it('空白书名/作者名不追加模板', () => {
    expect(applyTitleAuthor('一幅封面', '   ', '\t')).toBe('一幅封面')
  })

  it('书名按模板 {title} 占位替换并以空行追加', () => {
    const result = applyTitleAuthor('一幅封面', '星海拾荒人')
    const expected = `一幅封面\n\n${C().imageGeneration.titleInstructionTemplate.replaceAll('{title}', '星海拾荒人')}`
    expect(result).toBe(expected)
    expect(result).toContain('星海拾荒人')
  })

  it('书名与作者名同时提供时按「书名在前、作者名在后」追加各自模板', () => {
    const result = applyTitleAuthor('一幅封面', '星海拾荒人', '墨客')
    const titlePart = C().imageGeneration.titleInstructionTemplate.replaceAll('{title}', '星海拾荒人')
    const authorPart = C().imageGeneration.authorInstructionTemplate.replaceAll('{author}', '墨客')
    expect(result).toBe(`一幅封面\n\n${titlePart}\n\n${authorPart}`)
  })

  it('仅作者名时不追加书名模板', () => {
    const result = applyTitleAuthor('一幅封面', undefined, '墨客')
    expect(result).not.toContain('{title}')
    expect(result).toBe(`一幅封面\n\n${C().imageGeneration.authorInstructionTemplate.replaceAll('{author}', '墨客')}`)
  })

  it('书名与「作者名著」两条文字约束都落到提示词里（封面必显文字的硬要求）', () => {
    const result = applyTitleAuthor('一幅封面', '星海拾荒人', '墨客')
    // 书名：一字不差地完整渲染 + 禁裁切
    expect(result).toContain('「星海拾荒人」')
    expect(C().imageGeneration.titleInstructionTemplate).toContain('不得改写')
    expect(C().imageGeneration.titleInstructionTemplate).toContain('裁切')
    // 作者行：渲染形态是「作者名著」，模板本身带「著」字（值只放纯作者名）
    expect(result).toContain('「墨客著」')
    expect(C().imageGeneration.authorInstructionTemplate).toContain('{author}著')
    expect(C().imageGeneration.authorInstructionTemplate).toContain('「著」不得省略')
    // 占位符全部被替换（模板里不得残留 {title}/{author}）
    expect(result).not.toContain('{title}')
    expect(result).not.toContain('{author}')
  })
})

describe('buildImageFileName', () => {
  const template = C().imageGeneration.fileNameTemplate

  it('单张：{timestamp} 替换为毫秒时间戳，扩展名按 mediaType 映射', () => {
    expect(buildImageFileName(template, 1712345678901, 'image/png', 0, 1)).toBe('封面-1712345678901.png')
  })

  it('mediaType 为 image/jpeg 时模板扩展名替换为 .jpg', () => {
    expect(buildImageFileName(template, 1712345678901, 'image/jpeg', 0, 1)).toBe('封面-1712345678901.jpg')
  })

  it('未知 mediaType 回退 image/png 的映射扩展名', () => {
    expect(buildImageFileName(template, 1712345678901, 'image/tiff', 0, 1)).toBe('封面-1712345678901.png')
  })

  it('多张：追加 -1/-2 序号且共享同一时间戳', () => {
    expect(buildImageFileName(template, 1712345678901, 'image/png', 0, 2)).toBe('封面-1712345678901-1.png')
    expect(buildImageFileName(template, 1712345678901, 'image/png', 1, 2)).toBe('封面-1712345678901-2.png')
  })
})

describe('assertSafeOutputDir', () => {
  it('常规相对目录原样归一返回', () => {
    expect(assertSafeOutputDir('设计/封面设计')).toBe('设计/封面设计')
  })

  it('反斜杠、. 段、重复与结尾斜杠归一为 POSIX 相对路径', () => {
    expect(assertSafeOutputDir('.\\设计\\\\封面设计/')).toBe('设计/封面设计')
    expect(assertSafeOutputDir('./设计//封面设计')).toBe('设计/封面设计')
  })

  it('拒绝路径遍历（..）', () => {
    expect(() => assertSafeOutputDir('../逃逸')).toThrow('路径遍历')
    expect(() => assertSafeOutputDir('设计/../../逃逸')).toThrow('路径遍历')
  })

  it('拒绝绝对路径与盘符路径', () => {
    expect(() => assertSafeOutputDir('/etc/covers')).toThrow('相对路径')
    expect(() => assertSafeOutputDir('C:\\covers')).toThrow('相对路径')
  })

  it('拒绝 .inkmind 配置目录前缀', () => {
    expect(() => assertSafeOutputDir('.inkmind/covers')).toThrow('.inkmind')
  })

  it('拒绝空串与归一后为空的目录', () => {
    expect(() => assertSafeOutputDir('   ')).toThrow('图片输出目录无效')
    expect(() => assertSafeOutputDir('./')).toThrow('图片输出目录无效')
  })
})

describe('resolveImageModelRef', () => {
  const models: ModelsFile = {
    providers: [],
    imageProviders: [
      { id: 'p1', name: '图像服务甲', api: 'openai-images', baseUrl: 'https://api.example.com/v1', models: [{ id: 'm1', label: '模型一' }] }
    ],
    defaultImageModelId: 'p1:m1'
  }

  it('缺省引用解析到 defaultImageModelId', () => {
    const resolved = resolveImageModelRef(models)
    expect(resolved.fullId).toBe('p1:m1')
    expect(resolved.provider.id).toBe('p1')
    expect(resolved.modelId).toBe('m1')
  })

  it('显式引用优先于默认值', () => {
    const resolved = resolveImageModelRef(models, ' p1:m1 ')
    expect(resolved.fullId).toBe('p1:m1')
  })

  it('未配置任何引用时抛未配置中文提示', () => {
    expect(() => resolveImageModelRef({ providers: [], imageProviders: [], defaultImageModelId: null }))
      .toThrow(C().imageGeneration.notConfiguredMessage)
  })

  it('已配置图像模型但未设默认引用时按「去设默认」中文提示拒绝（不得让用户重复添加供应商）', () => {
    const noDefault: ModelsFile = { ...models, defaultImageModelId: null }
    expect(() => resolveImageModelRef(noDefault)).toThrow(C().imageGeneration.noDefaultModelMessage)
    // 显式传入引用时不受默认缺失影响（工具可自带 providerId:modelId 出图）
    expect(resolveImageModelRef(noDefault, 'p1:m1').fullId).toBe('p1:m1')
  })

  it('引用形态非法（无冒号分隔）抛中文错误', () => {
    expect(() => resolveImageModelRef(models, 'nocolon')).toThrow('图像模型引用无效')
    expect(() => resolveImageModelRef(models, ':m1')).toThrow('图像模型引用无效')
    expect(() => resolveImageModelRef(models, 'p1:')).toThrow('图像模型引用无效')
  })

  it('模型段内含冒号时按首个冒号切分，能解析到该模型', () => {
    // 网关模型名常见形态（如 `commandcode/recursive/flint-v1.0:free`）：供应商段不含冒号，
    // 模型段内的冒号必须原样保留，否则引用永远解析不到条目
    const colonId = 'commandcode/recursive/flint-v1.0:free'
    const colonModels: ModelsFile = {
      providers: [],
      imageProviders: [
        { id: 'p1', name: '图像服务甲', api: 'openai-images', baseUrl: 'https://api.example.com/v1', models: [{ id: colonId, label: 'Flint' }] },
      ],
      defaultImageModelId: `p1:${colonId}`,
    }
    const byDefault = resolveImageModelRef(colonModels)
    expect(byDefault.provider.id).toBe('p1')
    expect(byDefault.modelId).toBe(colonId)
    expect(byDefault.fullId).toBe(`p1:${colonId}`)
    // 显式引用同一形态同样命中
    expect(resolveImageModelRef(colonModels, `p1:${colonId}`).modelId).toBe(colonId)
  })

  it('供应商或模型不存在时抛中文错误并列出已配置模型', () => {
    expect(() => resolveImageModelRef(models, 'ghost:m1')).toThrow(/图像模型不存在.*p1:m1/)
    expect(() => resolveImageModelRef(models, 'p1:ghost')).toThrow(/图像模型不存在.*p1:m1/)
  })

  it('损坏条目（缺字符串 id 的模型）不进入已配置清单', () => {
    const broken: ModelsFile = {
      providers: [],
      imageProviders: [{ id: 'p1', api: 'openai-images', models: [{ id: '' }, null as never] }],
      defaultImageModelId: null
    }
    expect(() => resolveImageModelRef(broken, 'p1:x')).toThrow('已配置模型：无')
  })
})
