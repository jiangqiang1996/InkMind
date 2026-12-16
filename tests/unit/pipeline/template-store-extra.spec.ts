// 流水线模板存储（template-store.ts）补充覆盖：损坏档案的恢复链路与写盘故障
//
// 与 definition-store.spec.ts 分工：那边钉住「保存/删除/恢复出厂」的主闭环，
// 这边钉住「缺失、整体损坏、条目级非法各自怎么恢复」与「读、写、备份、复核任一环节失败时的行为」。
// 恢复的四道关口逐条钉住：先备份原档 → 复核原档未被并发改动 → 回写出厂 → 全部成功才放行。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  deleteTemplate,
  getTemplateFilePath,
  listAllTemplates,
  listFactoryTemplateGaps,
  mergeFactoryTemplates,
  resetTemplatesToDefaults,
  saveTemplate,
  validatePipelineTemplate,
} from '../../../src/main/pipeline/template-store.js'

/** 模板文件读写故障注入点：返回 null 表示「照常走真实实现」 */
const hooks = vi.hoisted(() => ({
  readFile: null as null | ((path: string) => Promise<string> | null),
  writeFile: null as null | ((path: string) => Promise<void> | null),
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const loose = actual as unknown as Record<string, (...args: unknown[]) => unknown>
  return {
    ...actual,
    readFile: ((path: string, ...rest: unknown[]) => {
      const hook = hooks.readFile
      if (hook) {
        const injected = hook(path)
        if (injected !== null) return injected
      }
      return loose.readFile(path, ...rest)
    }) as unknown as typeof actual.readFile,
    writeFile: ((path: string, ...rest: unknown[]) => {
      const hook = hooks.writeFile
      if (hook) {
        const injected = hook(path)
        if (injected !== null) return injected
      }
      return loose.writeFile(path, ...rest)
    }) as unknown as typeof actual.writeFile,
  }
})

const errnoError = (code: string): Error => Object.assign(new Error(code), { code })

let inkmindDir: string
let filePath: string

const task = (id: string): Record<string, unknown> => ({ kind: 'task', id, goal: '做点事', agentId: 'writer' })

/** 直接写入一份模板档案（绕过写队列，构造「盘上就是这样」的形态） */
const writeTemplatesFile = async (content: string): Promise<void> => {
  await mkdir(inkmindDir, { recursive: true })
  await writeFile(filePath, content, 'utf-8')
}

const factoryCount = async (): Promise<number> => (await listAllTemplates(inkmindDir)).length

beforeEach(async () => {
  hooks.readFile = null
  hooks.writeFile = null
  inkmindDir = join(await mkdtemp(join(tmpdir(), 'inkmind-tstore-')), '.inkmind')
  await mkdir(join(inkmindDir, 'agents'), { recursive: true })
  await writeFile(join(inkmindDir, 'agents', 'custom-agents.json'), '[]', 'utf-8')
  filePath = getTemplateFilePath(inkmindDir)
})

afterEach(async () => {
  hooks.readFile = null
  hooks.writeFile = null
  await rm(inkmindDir, { recursive: true, force: true })
})

describe('模板参数形态', () => {
  it('非对象（含数组）即拒绝', () => {
    expect(() => validatePipelineTemplate(null)).toThrow(/模板参数无效/)
    expect(() => validatePipelineTemplate('长篇模板')).toThrow(/模板参数无效/)
    expect(() => validatePipelineTemplate([{ id: 't', name: '甲', blocks: [] }])).toThrow(/模板参数无效/)
  })

  it('持续创作配置显式 null 即拒绝，不当作缺省静默丢弃', async () => {
    expect(() => validatePipelineTemplate({ id: 'continuous', name: '持续创作', blocks: [], authoring: null }))
      .toThrow('自动创作配置无效')
    await expect(saveTemplate(inkmindDir, { id: 'continuous', name: '持续创作', blocks: [], authoring: null }))
      .rejects.toThrow('自动创作配置无效')
    expect((await listAllTemplates(inkmindDir)).some(item => item.id === 'continuous')).toBe(false)
  })

  it('模板 ID 只允许字母数字下划线与连字符', () => {
    expect(() => validatePipelineTemplate({ id: '带 空格', name: '甲', blocks: [] })).toThrow(/仅允许字母、数字、下划线与连字符/)
  })

  it('描述含 NUL 即拒绝，避免模板可保存但实例化必失败', () => {
    expect(() => validatePipelineTemplate({ id: 't', name: '甲', description: '坏\0描述', blocks: [] })).toThrow('模板描述无效')
  })

  it('模板作品类型只接受 novel / screenplay / shared', () => {
    expect(() => validatePipelineTemplate({ id: 't', name: '甲', kind: 'mystery', blocks: [] }))
      .toThrow('模板作品类型无效（只能是 novel、screenplay 或 shared）')
    expect(validatePipelineTemplate({ id: 't', name: '甲', kind: 'screenplay', blocks: [] }).kind).toBe('screenplay')
  })

  it('描述缺省即空串；超长按上限截断（不因描述过长拒绝整条模板）', () => {
    expect(validatePipelineTemplate({ id: 't', name: '甲', blocks: [] }).description).toBe('')
    const long = 'x'.repeat(5000)
    expect(validatePipelineTemplate({ id: 't', name: '甲', description: long, blocks: [] }).description).toHaveLength(2000)
  })
})

describe('档案缺失与整体损坏：备份后回退出厂', () => {
  it('档案缺失即写出厂模板并落盘（不是空列表）', async () => {
    const list = await listAllTemplates(inkmindDir)
    expect(list.length).toBeGreaterThanOrEqual(4)
    await expect(listAllTemplates(inkmindDir)).resolves.toHaveLength(list.length)
  })

  it('非法 JSON 即先备份原档再回写出厂', async () => {
    await writeTemplatesFile('{ 这不是 JSON')
    const list = await listAllTemplates(inkmindDir)
    expect(list.length).toBeGreaterThanOrEqual(4)
    const backup = await (await import('node:fs/promises')).readFile(`${filePath}.bak`, 'utf-8')
    expect(backup).toBe('{ 这不是 JSON')
  })

  it('根结构不是对象（数组 / 字符串 / null）即回退出厂', async () => {
    for (const content of ['[]', '"不是对象"', 'null']) {
      await writeTemplatesFile(content)
      await expect(listAllTemplates(inkmindDir)).resolves.toHaveLength(await factoryCount())
    }
  })

  it('templates 不是数组即回退出厂（诊断写明「templates 字段不是数组」）', async () => {
    await writeTemplatesFile(JSON.stringify({ templates: { 长篇: {} } }))
    await expect(listAllTemplates(inkmindDir)).resolves.toHaveLength(await factoryCount())
  })
})

describe('条目级非法：整档回退出厂而不是把合法子集交给调用方', () => {
  it('含非法条目即回退出厂（诊断指明第几项）', async () => {
    await writeTemplatesFile(JSON.stringify({
      templates: [
        { id: 'good', name: '甲', blocks: [] },
        { id: '没有名字', blocks: [] },
      ],
    }))
    const list = await listAllTemplates(inkmindDir)
    expect(list.some(item => item.id === 'good')).toBe(false)
    expect(list.length).toBeGreaterThanOrEqual(4)
  })

  it('重复模板 ID 即回退出厂（不静默取首条）', async () => {
    await writeTemplatesFile(JSON.stringify({
      templates: [
        { id: 'dup', name: '甲', blocks: [] },
        { id: 'dup', name: '乙', blocks: [] },
      ],
    }))
    const list = await listAllTemplates(inkmindDir)
    expect(list.filter(item => item.id === 'dup')).toEqual([])
    expect(list.length).toBeGreaterThanOrEqual(4)
  })
})

describe('删除到只剩一个即拒绝', () => {
  it('至少保留一个模板（作者不可能把模板清空到无路可走）', async () => {
    await writeTemplatesFile(JSON.stringify({ templates: [{ id: 'only', name: '独苗', blocks: [] }] }))
    await expect(deleteTemplate(inkmindDir, 'only')).rejects.toThrow(/至少需要保留一个模板/)
    expect(await listAllTemplates(inkmindDir)).toHaveLength(1)
  })
})

// 出厂模板随应用升级新增时，既有工作空间的模板文件是种子时的旧副本，新模板不会自动出现；
// 「恢复出厂模板」是全量覆盖（会连用户自建模板一起没），不能当增量通道用——
// 故增量交付走「补齐出厂模板」这条只做加法的通道。
describe('出厂模板增量补齐（只做加法）', () => {
  it('工作空间缺出厂模板时，差集如实列出（已持有的不算缺）', async () => {
    await writeTemplatesFile(JSON.stringify({ templates: [{ id: 'template-long-form', name: '长篇', blocks: [] }] }))
    const gaps = await listFactoryTemplateGaps(inkmindDir)
    expect(gaps.some(item => item.id === 'template-long-form')).toBe(false)
    expect(gaps.length).toBeGreaterThan(0)
  })

  it('补齐只追加缺失条目：已有条目（含用户改过的）原样保留', async () => {
    await writeTemplatesFile(JSON.stringify({ templates: [{ id: 'template-long-form', name: '我改过的长篇', blocks: [] }] }))
    const added = await mergeFactoryTemplates(inkmindDir)
    expect(added.length).toBeGreaterThan(0)
    const list = await listAllTemplates(inkmindDir)
    expect(list.find(item => item.id === 'template-long-form')?.name).toBe('我改过的长篇')
    expect(list).toHaveLength(added.length + 1)
  })

  it('补齐幂等：再补一次没有新增', async () => {
    await mergeFactoryTemplates(inkmindDir)
    await expect(mergeFactoryTemplates(inkmindDir)).resolves.toEqual([])
  })

  it('档案缺失时补齐无新增（缺失即恢复出厂，已无差集）', async () => {
    await expect(mergeFactoryTemplates(inkmindDir)).resolves.toEqual([])
    expect((await listAllTemplates(inkmindDir)).length).toBeGreaterThanOrEqual(4)
  })

  it('补齐只按 id 对比：用户自建模板不受影响，缺失的出厂条目被补回', async () => {
    await writeTemplatesFile(JSON.stringify({ templates: [{ id: 'my-own', name: '我自建的', blocks: [] }] }))
    const added = await mergeFactoryTemplates(inkmindDir)
    expect(added.length).toBeGreaterThan(0)
    expect(added.some(item => item.id === 'my-own')).toBe(false)
    const list = await listAllTemplates(inkmindDir)
    expect(list.find(item => item.id === 'my-own')?.name).toBe('我自建的')
  })
})

describe('读盘故障', () => {
  it('档案读不出（非 ENOENT）即上抛并留痕（不静默回退出厂掩盖磁盘故障）', async () => {
    hooks.readFile = () => Promise.reject(errnoError('EACCES'))
    await expect(listAllTemplates(inkmindDir)).rejects.toMatchObject({ code: 'EACCES' })
  })
})

describe('写盘故障：备份 → 复核 → 回写逐道关口', () => {
  it('档案缺失时的出厂落盘失败即上抛（不留下半份档案）', async () => {
    hooks.writeFile = () => Promise.reject(errnoError('ENOSPC'))
    await expect(listAllTemplates(inkmindDir)).rejects.toMatchObject({ code: 'ENOSPC' })
  })

  it('原档备份写失败即停止恢复（绝不覆盖作者原文）', async () => {
    await writeTemplatesFile('{ 这不是 JSON')
    hooks.writeFile = () => Promise.reject(errnoError('EACCES'))
    await expect(listAllTemplates(inkmindDir)).rejects.toThrow(/模板原档备份失败，已停止恢复/)
    // 原档仍在，未被出厂内容覆盖
    const { readFile: realReadFile } = await import('node:fs/promises')
    await expect(realReadFile(filePath, 'utf-8')).resolves.toBe('{ 这不是 JSON')
  })

  it('备份后复核读失败即停止恢复（无法确认原档未被并发改动）', async () => {
    await writeTemplatesFile('{ 这不是 JSON')
    let calls = 0
    hooks.readFile = path => {
      if (path !== filePath) return null
      calls += 1
      return calls === 1 ? Promise.resolve('{ 这不是 JSON') : Promise.reject(errnoError('EACCES'))
    }
    await expect(listAllTemplates(inkmindDir)).rejects.toMatchObject({ code: 'EACCES' })
  })

  it('备份期间原档被外部改动即拒绝覆盖（不拿别人的新内容覆盖自己的备份）', async () => {
    await writeTemplatesFile('{ 这不是 JSON')
    let calls = 0
    hooks.readFile = path => {
      if (path !== filePath) return null
      calls += 1
      return Promise.resolve(calls === 1 ? '{ 这不是 JSON' : '{ 别人改过了')
    }
    await expect(listAllTemplates(inkmindDir)).rejects.toThrow(/模板文件在恢复期间发生变化，已停止覆盖/)
  })

  it('备份成功但回写出厂失败即上抛（原档已备份，可人工兜底）', async () => {
    await writeTemplatesFile('{ 这不是 JSON')
    // 原子写先写临时文件再 rename，故按「第几次写」区分备份与回写
    let calls = 0
    hooks.writeFile = () => {
      calls += 1
      return calls === 1 ? null : Promise.reject(errnoError('ENOSPC'))
    }
    await expect(listAllTemplates(inkmindDir)).rejects.toMatchObject({ code: 'ENOSPC' })
  })

  it('保存 / 删除 / 恢复出厂的写失败一律上抛（不留半份档案）', async () => {
    await saveTemplate(inkmindDir, { id: 't1', name: '甲', blocks: [task('a')] })
    hooks.writeFile = () => Promise.reject(errnoError('ENOSPC'))
    await expect(saveTemplate(inkmindDir, { id: 't2', name: '乙', blocks: [] })).rejects.toMatchObject({ code: 'ENOSPC' })
    await expect(deleteTemplate(inkmindDir, 't1')).rejects.toMatchObject({ code: 'ENOSPC' })
    await expect(resetTemplatesToDefaults(inkmindDir)).rejects.toMatchObject({ code: 'ENOSPC' })
  })

  it('一次失败之后后续操作照常（写队列不因单次失败而断链）', async () => {
    hooks.writeFile = () => Promise.reject(errnoError('ENOSPC'))
    await expect(listAllTemplates(inkmindDir)).rejects.toMatchObject({ code: 'ENOSPC' })
    hooks.writeFile = null
    await expect(listAllTemplates(inkmindDir)).resolves.toHaveLength(await factoryCount())
  })
})
