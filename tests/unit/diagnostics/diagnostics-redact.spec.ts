import { describe, it, expect } from 'vitest'
import {
  collectSecretValuesFromConfig,
  redactFullText,
  redactLiterals,
  redactLogContentFields,
  redactPatterns,
  replaceKnownSecrets,
  sanitizeConfigValue,
  sanitizeUrl
} from '../../../src/main/diagnostics/redact.js'

describe('diagnostics 脱敏纯函数', () => {
  it('已知密钥精确替换：长串优先；完整诊断模式不改动其它内容', () => {
    const secrets = ['sk-abcdefgh12345678', 'short-key-value']
    const input = '完整对话正文 PROMPT_MARKER 保持不变；key=sk-abcdefgh12345678 ok=1'
    const out = redactFullText(input, secrets)
    expect(out).toContain('完整对话正文 PROMPT_MARKER 保持不变')
    expect(out).not.toContain('sk-abcdefgh12345678')
    expect(out).toContain('key=*** ok=1')
    expect(replaceKnownSecrets('a short-key-value b', ['short'])).toBe('a short-key-value b')
    expect(replaceKnownSecrets('a short-key-value b', secrets)).toBe('a *** b')
  })

  it('精简模式模式脱敏：sk-/Bearer/敏感键值/URL query/用户主目录', () => {
    const text = [
      'sk-secret-12345678',
      'Authorization header Bearer abcdefghijklmnop',
      'api_key=plainvalue token: "tok123456"',
      'https://user:pass@example.com/image.png?key=sk-query-secret&x=1',
      'C:\\Users\\alice\\Documents\\novel.txt',
      '/home/bob/work.txt'
    ].join('\n')
    const out = redactPatterns(text)
    for (const forbidden of ['sk-secret-12345678', 'abcdefghijklmnop', 'plainvalue', 'tok123456', 'pass@', 'sk-query-secret', 'alice', 'bob']) {
      expect(out).not.toContain(forbidden)
    }
    expect(out).toContain('Bearer ***')
    expect(out).toContain('C:\\Users\\***')
    expect(out).toContain('/home/***')
  })

  it('精简模式日志内容字段裁剪：text=/prompt= 等用户文本值置为已省略', () => {
    const line = '2026-12-19 18:32:13 [INFO] [agent:chat] agentId=publish text="一段用户提示词" prompt=\'另一段\' tool=generate_image'
    const out = redactLogContentFields(line)
    expect(out).toContain('agentId=publish')
    expect(out).toContain('tool=generate_image')
    expect(out).not.toContain('一段用户提示词')
    expect(out).not.toContain('另一段')
    expect(out).toContain('text="[已省略]"')
  })

  it('作品名/作者名字面量替换只作用于精简模式辅助', () => {
    const out = redactLiterals('作者墨客写了《星海拾荒人》与测试内容', ['墨客', '星海拾荒人', '', '单'], '[已省略]')
    expect(out).toBe('作者[已省略]写了《[已省略]》与测试内容')
  })

  it('URL 脱敏剥离 userinfo 并打码 query 值，保留主机与路径', () => {
    expect(String(sanitizeUrl('https://user:pass@img.example/v1/models?key=secret&x=1'))).toBe('https://***@img.example/v1/models?key=***&x=***')
    expect(sanitizeUrl('not a url')).toBe('not a url')
    expect(sanitizeUrl(123)).toBe(123)
  })

  it('配置对象递归脱敏：敏感键/headers/env 值打码、URL 去凭据、保留模型与绑定结构', () => {
    const config = {
      providers: [{
        id: 'p1',
        name: '供应商',
        api: 'openai-completions',
        baseUrl: 'https://api.example/v1?token=secret-query',
        headers: { Authorization: 'Bearer HEADER_SECRET', 'X-Other': 'v' },
        env: { MY_TOKEN: 'ENV_SECRET' },
        models: [{ id: 'm1', label: '模型一' }]
      }],
      imageProviders: [{ id: 'img1', api: 'openai-images', apiKey: 'direct-secret', baseUrl: 'https://img.example/v1' }],
      defaultImageModelId: 'img1:model'
    }
    const sanitized = sanitizeConfigValue(config) as Record<string, any>
    expect(sanitized.providers[0].models).toEqual([{ id: 'm1', label: '模型一' }])
    expect(sanitized.providers[0].headers).toEqual({ Authorization: '***', 'X-Other': '***' })
    expect(sanitized.providers[0].env).toEqual({ MY_TOKEN: '***' })
    expect(sanitized.providers[0].baseUrl).toContain('token=***')
    expect(sanitized.providers[0].baseUrl).not.toContain('secret-query')
    expect(sanitized.imageProviders[0].apiKey).toBe('***')
    expect(sanitized.imageProviders[0].baseUrl).toBe('https://img.example/v1')

    const collected: string[] = []
    collectSecretValuesFromConfig(config, collected)
    expect(collected).toEqual(expect.arrayContaining(['secret-query', 'Bearer HEADER_SECRET', 'v', 'ENV_SECRET', 'direct-secret']))
  })
})
