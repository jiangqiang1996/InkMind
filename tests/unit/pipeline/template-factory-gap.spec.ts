// 出厂模板差集（template-store.listFactoryTemplateGaps）：差集口径与失败降级
//
// 差集是「出厂新增模板」的提示面：既有工作空间的模板文件是种子时的旧副本，
// 升级新增的出厂模板不会自动出现，界面据此提示「补齐出厂模板」。
// 本组钉两条：差集按 id 对比（工作空间已有的条目不算缺）；出厂清单读不出来时降级为空集
// （模板清单本身照常可用，只是界面不提示补齐）。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const bundled = vi.hoisted(() => ({ value: [] as unknown[], fail: false }))

vi.mock('../../../src/main/fs/builtin-defaults.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/builtin-defaults.js')>()
  return {
    ...actual,
    readBundledPipelineTemplates: async () => {
      if (bundled.fail) throw new Error('出厂模板文件不可读')
      return bundled.value as never
    },
  }
})

const { getTemplateFilePath, listAllTemplates, listFactoryTemplateGaps, mergeFactoryTemplates, resetTemplatesToDefaults } =
  await import('../../../src/main/pipeline/template-store.js')

let inkmindDir: string

const template = (id: string, name: string): Record<string, unknown> => ({ id, name, description: '', blocks: [] })

beforeEach(async () => {
  bundled.value = [template('tpl-a', '甲'), template('tpl-b', '乙')]
  bundled.fail = false
  inkmindDir = join(await mkdtemp(join(tmpdir(), 'inkmind-gap-')), '.inkmind')
  await mkdir(inkmindDir, { recursive: true })
})

afterEach(async () => {
  bundled.value = []
  bundled.fail = false
  await rm(inkmindDir, { recursive: true, force: true })
})

describe('出厂模板差集', () => {
  it('工作空间没有的出厂条目即差集（已有的不算缺）', async () => {
    await writeFile(
      getTemplateFilePath(inkmindDir),
      JSON.stringify({ templates: [template('tpl-a', '甲')] }),
      'utf-8',
    )
    const gaps = await listFactoryTemplateGaps(inkmindDir)
    expect(gaps.map(item => item.id)).toEqual(['tpl-b'])
  })

  it('出厂清单读不出来时降级为空集（模板清单本身照常可用）', async () => {
    await writeFile(
      getTemplateFilePath(inkmindDir),
      JSON.stringify({ templates: [template('tpl-a', '甲')] }),
      'utf-8',
    )
    bundled.fail = true
    await expect(listFactoryTemplateGaps(inkmindDir)).resolves.toEqual([])
    expect((await listAllTemplates(inkmindDir)).map(item => item.id)).toEqual(['tpl-a'])
  })

  it('出厂清单逐条校验失败时，补齐与恢复均不得写入坏条目', async () => {
    const original = JSON.stringify({ templates: [template('tpl-a', '甲')] })
    await writeFile(getTemplateFilePath(inkmindDir), original, 'utf-8')
    bundled.value = [template('tpl-b', '乙'), { id: '坏 id', name: '坏条目', blocks: [] }]
    await expect(mergeFactoryTemplates(inkmindDir)).rejects.toThrow('第 2 项无效')
    await expect(resetTemplatesToDefaults(inkmindDir)).rejects.toThrow('第 2 项无效')
    await expect(readFile(getTemplateFilePath(inkmindDir), 'utf-8')).resolves.toBe(original)
  })

  it('损坏工作空间档案的自动恢复也必须先通过出厂清单逐条校验', async () => {
    const original = '{ 坏 JSON'
    await writeFile(getTemplateFilePath(inkmindDir), original, 'utf-8')
    bundled.value = [template('tpl-b', '乙'), { id: '坏 id', name: '坏条目', blocks: [] }]
    await expect(listAllTemplates(inkmindDir)).rejects.toThrow('第 2 项无效')
    await expect(readFile(getTemplateFilePath(inkmindDir), 'utf-8')).resolves.toBe(original)
  })

  it('出厂清单重复 ID 同样拒绝补齐与恢复', async () => {
    const original = JSON.stringify({ templates: [template('tpl-a', '甲')] })
    await writeFile(getTemplateFilePath(inkmindDir), original, 'utf-8')
    bundled.value = [template('tpl-b', '乙'), template('tpl-b', '乙的副本')]
    await expect(mergeFactoryTemplates(inkmindDir)).rejects.toThrow('重复模板 ID tpl-b')
    await expect(resetTemplatesToDefaults(inkmindDir)).rejects.toThrow('重复模板 ID tpl-b')
    await expect(readFile(getTemplateFilePath(inkmindDir), 'utf-8')).resolves.toBe(original)
  })
})
