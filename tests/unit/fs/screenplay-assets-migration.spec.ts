// 旧工作空间迁移：视觉资产独立代理（screenplay-assets）补齐预设、技能绑定、目录归属与作用域。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { rmWithRetry } from '../../helpers/cleanup'

vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app 在单测中不可用') },
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

import { syncScreenplayAssetsAgent } from '../../../src/main/fs/workspace-seed.js'
import { parseAgentPresetsText, serializeAgentPresets } from '../../../src/main/fs/agent-presets-format.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const OLD_CHARACTER_PREFIX = '你是剧本项目的角色与视觉资产设计师——人物必须有可演的目标、阻碍、弧光与可辨识声线，外形与音色描述必须能直接服务选角、美术与拍摄；你按项目设定克制地做减法，不堆无功能角色与装饰性道具。'

let root = ''
let ink = ''

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-assets-migration-'))
  ink = join(root, '.inkmind')
  await mkdir(join(ink, 'agents'), { recursive: true })
  await writeJson(join(ink, '.seed-marker.json'), { seededAt: 'old', seededSkills: ['extract-visual-assets'] })
  await writeJson(join(ink, 'agents', 'skill-bindings.json'), {
    bindings: {
      'screenplay-character': ['build-script-character', 'extract-visual-assets'],
      'screenplay-writer': ['write-script'],
    },
    disabled: [],
  })
  await writeJson(join(ink, 'agents', 'directory-mapping.json'), {
    novel: {},
    screenplay: { '设计/角色设计/': 'screenplay-character', '设计/视觉资产/': 'screenplay-character' },
  })
  await writeJson(join(ink, 'agents', 'scope-matrix.json'), { 'screenplay-character': 'novel' })
  const factoryPresets = parseAgentPresetsText(await readFile(join(repoRoot, 'defaults', 'agent-presets.yml'), 'utf-8'))
  delete factoryPresets.agents['screenplay-assets']
  if (factoryPresets.agents['screenplay-character']) {
    factoryPresets.agents['screenplay-character'] = { ...factoryPresets.agents['screenplay-character']!, prefix: OLD_CHARACTER_PREFIX }
  }
  await writeFile(join(ink, 'agent-presets.yml'), serializeAgentPresets(factoryPresets), 'utf-8')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(root)
})

describe('视觉资产独立代理迁移', () => {
  it('补齐新代理预设与绑定，把提取技能和视觉资产目录从角色代理迁给视觉资产代理，并记录迁移标记', async () => {
    await syncScreenplayAssetsAgent(ink)
    const bindings = JSON.parse(await readFile(join(ink, 'agents', 'skill-bindings.json'), 'utf-8')) as { bindings: Record<string, string[]>; disabled: string[] }
    expect(bindings.bindings['screenplay-assets']).toEqual(['extract-visual-assets'])
    expect(bindings.bindings['screenplay-character']).toEqual(['build-script-character'])
    expect(bindings.bindings['screenplay-writer']).toEqual(['write-script'])
    expect(bindings.disabled).toEqual([])

    const mapping = JSON.parse(await readFile(join(ink, 'agents', 'directory-mapping.json'), 'utf-8')) as { screenplay: Record<string, string> }
    expect(mapping.screenplay['设计/视觉资产/']).toBe('screenplay-assets')
    expect(mapping.screenplay['设计/角色设计/']).toBe('screenplay-character')

    const scopes = JSON.parse(await readFile(join(ink, 'agents', 'scope-matrix.json'), 'utf-8')) as Record<string, string>
    expect(scopes['screenplay-assets']).toBe('novel')

    const presets = parseAgentPresetsText(await readFile(join(ink, 'agent-presets.yml'), 'utf-8'))
    expect(presets.agents['screenplay-assets']?.prefix).toContain('视觉资产设计师')
    expect(presets.agents['screenplay-character']?.prefix).not.toContain('视觉资产设计师')
    expect(presets.agents['screenplay-character']?.prefix).toContain('不为造型服务')

    const marker = JSON.parse(await readFile(join(ink, '.seed-marker.json'), 'utf-8')) as { screenplayAssetsAgentMigrated?: boolean }
    expect(marker.screenplayAssetsAgentMigrated).toBe(true)
  })

  it('用户把技能绑定条目改坏（非数组）时不覆盖用户文件；损坏标记缺 seededSkills 时跳过迁移', async () => {
    const broken = { bindings: { 'screenplay-character': '用户改坏', 'screenplay-assets': '用户改坏' }, disabled: [] }
    await writeJson(join(ink, 'agents', 'skill-bindings.json'), broken)
    await syncScreenplayAssetsAgent(ink)
    expect(JSON.parse(await readFile(join(ink, 'agents', 'skill-bindings.json'), 'utf-8'))).toEqual(broken)

    // 标记损坏：不迁移、不写标记（等修复流程处理）
    const brokenRoot = await mkdtemp(join(tmpdir(), 'inkmind-assets-migration-broken-'))
    try {
      const brokenInk = join(brokenRoot, '.inkmind')
      await mkdir(join(brokenInk, 'agents'), { recursive: true })
      const damaged = JSON.stringify({ seededAt: 'old' })
      await writeFile(join(brokenInk, '.seed-marker.json'), damaged, 'utf-8')
      await syncScreenplayAssetsAgent(brokenInk)
      expect(await readFile(join(brokenInk, '.seed-marker.json'), 'utf-8')).toBe(damaged)
    } finally {
      await rmWithRetry(brokenRoot)
    }
  })
})
