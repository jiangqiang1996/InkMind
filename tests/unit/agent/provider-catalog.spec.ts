/**
 * 官方目录读取面（provider-catalog）单元测试：真实 pi-ai 内置目录（版本钉死 0.87.1）
 * + constants.json settings.catalogProviders 覆盖层的合并结果。
 *
 * 目录内容随依赖升级漂移：本文件钉「稳定契约」——三家平台存在、认证形态、覆盖层字段、
 * 模型能力映射语义；具体模型数量与 id 只做存在性/形态断言，不写死易漂移的字面量清单
 * （唯一例外是钉版数据中的代表性模型，用于证明档位映射的三种语义分支）。
 */
import { describe, it, expect } from 'vitest'
import {
  catalogHasModel,
  catalogModelIds,
  catalogProviderSelectable,
  getCatalogProvider,
  listCatalogProviders,
} from '../../../src/main/agent/provider-catalog'

describe('provider-catalog 官方目录读取面', () => {
  it('全量目录来自 pi-ai 内置供应商（覆盖三家平台与非空模型清单）', () => {
    const providers = listCatalogProviders()
    expect(providers.length).toBeGreaterThanOrEqual(40)
    const ids = new Set(providers.map(provider => provider.id))
    for (const id of ['openrouter', 'opencode', 'opencode-go', 'openai', 'anthropic', 'amazon-bedrock']) {
      expect(ids.has(id), id).toBe(true)
    }
    const openrouter = getCatalogProvider('openrouter')!
    expect(openrouter.name).toBe('OpenRouter')
    expect(openrouter.models.length).toBeGreaterThan(100)
    expect(openrouter.keySupported).toBe(true)
    expect(openrouter.oauthSupported).toBe(true)
    expect(openrouter.helpUrl).toBe('https://openrouter.ai/keys')
    // opencode 为多协议混线供应商：模型 api 逐个来自目录（协议面不经过手写白名单）
    const opencodeApis = new Set(getCatalogProvider('opencode')!.models.map(model => model.api))
    expect(opencodeApis.size).toBeGreaterThan(1)
  })

  it('覆盖层合并：requiresBaseUrl / keyOptional / envFields 按 constants 生效', () => {
    expect(getCatalogProvider('azure-openai-responses')!.requiresBaseUrl).toBe(true)
    expect(getCatalogProvider('amazon-bedrock')!.keyOptional).toBe(true)
    expect(getCatalogProvider('google-vertex')!.keyOptional).toBe(true)
    // 仅 OAuth（无 apiKey 认证）的目录同样按「Key 可留空」处理
    const codex = getCatalogProvider('openai-codex')!
    expect(codex.keySupported).toBe(false)
    expect(codex.oauthSupported).toBe(true)
    expect(codex.keyOptional).toBe(true)
    expect(getCatalogProvider('cloudflare-workers-ai')!.envFields).toEqual([
      { name: 'CLOUDFLARE_ACCOUNT_ID', label: 'Cloudflare 账户 ID', placeholder: '32 位十六进制' },
    ])
    expect(getCatalogProvider('cloudflare-ai-gateway')!.envFields.map(field => field.name))
      .toEqual(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID'])
    // 无覆盖层条目的默认值
    expect(getCatalogProvider('openrouter')!.requiresBaseUrl).toBe(false)
    expect(getCatalogProvider('openrouter')!.envFields).toEqual([])
  })

  it('模型能力映射：thinkingLevelMap → 档位表（null 剔除 / xhigh·max 需显式 / off 缺省支持）', () => {
    const models = new Map(getCatalogProvider('opencode')!.models.map(model => [model.id, model]))
    // deepseek-v4-pro：off:null（不支持关闭）→ 档位表不含 off；high/max 原样透传
    const pro = models.get('deepseek-v4-pro')
    expect(pro?.reasoning).toBe(true)
    expect(pro?.reasoningEfforts).toEqual({ high: 'high', max: 'max' })
    // gpt-6-luna：off:'none'（支持关闭，wire 拼写 none）→ 档位表 off 为 'none'
    const luna = models.get('gpt-6-luna')
    expect(luna?.reasoningEfforts?.off).toBe('none')
    // 非推理模型不产出档位表
    const nonReasoning = getCatalogProvider('opencode')!.models.find(model => !model.reasoning)
    if (nonReasoning) expect(nonReasoning.reasoningEfforts).toBeUndefined()
  })

  it('catalogModelIds / catalogHasModel：命中与未命中', () => {
    const openrouter = getCatalogProvider('openrouter')!
    const first = openrouter.models[0].id
    expect([...catalogModelIds('openrouter')].includes(first)).toBe(true)
    expect(catalogHasModel('openrouter', first)).toBe(true)
    expect(catalogHasModel('openrouter', 'not-a-model')).toBe(false)
    expect(catalogHasModel('not-a-provider', first)).toBe(false)
    expect(catalogModelIds('not-a-provider').size).toBe(0)
  })

  it('getCatalogProvider：未知 id 返回 undefined', () => {
    expect(getCatalogProvider('not-a-provider')).toBeUndefined()
    expect(getCatalogProvider('openrouter')).toBeDefined()
  })

  it('catalogProviderSelectable：可选即可用（仅 OAuth / 零模型条目排除）', () => {
    const selectable = listCatalogProviders().filter(catalogProviderSelectable)
    // 可选条目必须都有 Key 通道且带模型（选择器只会展示这些）
    expect(selectable.length).toBeGreaterThanOrEqual(35)
    expect(selectable.every(provider => provider.keySupported && provider.models.length > 0)).toBe(true)
    expect(selectable.map(provider => provider.id)).not.toContain('openai-codex')
    expect(catalogProviderSelectable(getCatalogProvider('openai-codex')!)).toBe(false)
    expect(catalogProviderSelectable(getCatalogProvider('openrouter')!)).toBe(true)
  })
})
