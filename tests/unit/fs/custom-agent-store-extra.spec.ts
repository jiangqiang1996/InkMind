/**
 * 自定义代理存储补充覆盖（-extra，不改动既有 custom-agent-store.spec.ts）
 *
 * 覆盖既有 spec 未触达的两条读取缝：
 * - 宽容读取侧（listCustomAgents）：合法记录数超上限时隔离尾部并留痕、记录 id 越界
 *   （超长 / 模式非法 / 撞内置 ID）时整条跳过；
 * - 严格写侧（saveCustomAgent / deleteCustomAgent 入口的读-改-写）：
 *   注册表文件被手工改坏时的逐字段拒绝（记录形状、id/name/instructions/description、
 *   tools/skills 列表形态与非法工具名、model/scope/metadata 形状、重复 id、数量上限）、
 *   JSON 损坏与读盘故障（拒绝整份覆盖，原档逐字节保留）。
 * 权限矩阵退役后记录内不再有 permissions / mcpTools 字段：本文件钉住这两个字段被拒绝的
 * 旧形态已无法进入归一记录（读取侧忽略、写入侧只按现存字段裁决）。
 *
 * 错误文案一律取自 C().customAgent（CWD 真源），损坏文案取自源码中文串。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import type * as Fsp from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  listCustomAgents,
  saveCustomAgent,
  deleteCustomAgent,
  customAgentsPath,
} from '../../../src/main/fs/custom-agent-store'
import { C } from '../../../src/shared/app-config'
import { agentIds } from '../../../src/shared/types/agent'
import { rmWithRetry } from '../../helpers/cleanup'

// node:fs/promises 部分 mock：readFile 可受控抛错（模拟非 ENOENT 读盘故障），默认委托真实实现
const fspActual = vi.hoisted(() => ({ readFile: null as unknown as typeof Fsp.readFile }))
const { mockReadFile } = vi.hoisted(() => ({ mockReadFile: vi.fn() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof Fsp>()
  fspActual.readFile = mod.readFile
  mockReadFile.mockImplementation((...args: unknown[]) => (mod.readFile as (...a: unknown[]) => unknown)(...args))
  return { ...mod, readFile: mockReadFile }
})

// logger 部分 mock：注册表损坏与截断均留痕，断言钉 writeLog 通道
const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/logger.js')>()
  return { ...actual, writeLog: mockWriteLog }
})

const MESSAGES = C().customAgent.messages as Record<string, string>
const CFG = C().customAgent
const BUILTIN_ID = [...agentIds()][0]

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-custom-agents-x-'))
  await mkdir(join(dir, C().paths.agentDir), { recursive: true })
  mockReadFile.mockReset()
  mockReadFile.mockImplementation((...args: unknown[]) => (fspActual.readFile as (...a: unknown[]) => unknown)(...args))
  mockWriteLog.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(dir)
})

function draft(overrides: Record<string, unknown> = {}) {
  return { id: 'my-agent', name: '我的代理', instructions: '你是测试代理。', ...overrides }
}

/** 直接落盘一份手工改坏的注册表（绕过保存入口的校验） */
async function seedRaw(agents: unknown): Promise<string> {
  const content = typeof agents === 'string' ? agents : JSON.stringify({ agents })
  await writeFile(customAgentsPath(dir), content, 'utf-8')
  return content
}

/** 一条合法的完整记录（严格写侧各字段守卫用例在其上逐个改坏） */
function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ok-agent',
    name: '合法代理',
    instructions: '指令正文',
    metadata: { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
    ...overrides,
  }
}

function logTexts(): string[] {
  return mockWriteLog.mock.calls.map(call => `${String(call[0])} ${String(call[2])}`)
}

describe('listCustomAgents 宽容读取（记录数与 id 守卫）', () => {
  it('合法记录数超出上限：隔离尾部记录并留痕，前 limit 条照常可见', async () => {
    const rows = Array.from({ length: CFG.maxCount + 3 }, (_, index) => validRecord({
      id: `agent-${String(index).padStart(3, '0')}`,
    }))
    await seedRaw(rows)

    const agents = await listCustomAgents(dir)

    expect(agents).toHaveLength(CFG.maxCount)
    expect(agents.map(item => item.id)).toEqual(rows.slice(0, CFG.maxCount).map(row => row.id))
    const warns = logTexts()
    expect(warns.some(text => text.includes('注册表记录数超出上限，已隔离尾部记录')
      && text.includes(`total=${CFG.maxCount + 3}`)
      && text.includes(`limit=${CFG.maxCount}`))).toBe(true)
  })

  it('记录 id 越界（超长 / 模式非法 / 撞内置 ID）时整条跳过，其余条目保留', async () => {
    await seedRaw([
      validRecord({ id: 'a'.repeat(CFG.maxIdLength + 1) }),
      validRecord({ id: 'Bad_Id' }),
      validRecord({ id: BUILTIN_ID }),
      validRecord({ id: 'kept-agent' }),
    ])

    const agents = await listCustomAgents(dir)

    expect(agents.map(item => item.id)).toEqual(['kept-agent'])
    // 宽容读取侧对跳过条目只走 console.warn 留痕（不视为注册表损坏）
    expect(vi.mocked(console.warn).mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(logTexts().some(text => text.includes('注册表损坏'))).toBe(false)
  })
})

describe('写侧严格读取：注册表损坏逐字段拒绝', () => {
  /** 每条用例：种一份坏档 → 保存必须被拒 → 原档逐字节保留 */
  async function expectRejected(message: string, bad: unknown): Promise<void> {
    const content = typeof bad === 'string' ? bad : JSON.stringify({ agents: bad })
    await writeFile(customAgentsPath(dir), content, 'utf-8')
    await expect(saveCustomAgent(dir, draft() as never)).rejects.toThrow(`自定义代理注册表损坏：${message}`)
    // 拒绝整份覆盖：坏档原样保留，未被「修复」成合法清单
    expect(await readFile(customAgentsPath(dir), 'utf-8')).toBe(content)
  }

  it('JSON 损坏：拒绝整份覆盖并留痕原档解析失败', async () => {
    await expectRejected('JSON 解析失败', '{ 不是 JSON')
    expect(logTexts().some(text => text.includes('自定义代理注册表损坏：JSON 解析失败'))).toBe(true)
  })

  it('agents 段不是数组：拒绝（含 agents 为对象与顶层数组两种形态）', async () => {
    await writeFile(customAgentsPath(dir), JSON.stringify({ agents: { not: 'array' } }), 'utf-8')
    await expect(saveCustomAgent(dir, draft() as never)).rejects.toThrow('自定义代理注册表损坏：agents 必须是数组')
    await writeFile(customAgentsPath(dir), JSON.stringify([validRecord()]), 'utf-8')
    await expect(saveCustomAgent(dir, draft() as never)).rejects.toThrow('自定义代理注册表损坏：agents 必须是数组')
  })

  it('记录不是对象（含字符串/数组/空条）：拒绝', async () => {
    await expectRejected('记录必须是对象', ['not-an-object'])
    await expectRejected('记录必须是对象', [[validRecord()]])
    await expectRejected('记录必须是对象', [null])
  })

  it('id 无效或与内置代理冲突：拒绝', async () => {
    await expectRejected('id 无效或与内置代理冲突', [validRecord({ id: 'Bad_Id' })])
    await expectRejected('id 无效或与内置代理冲突', [validRecord({ id: BUILTIN_ID })])
    await expectRejected('id 无效或与内置代理冲突', [validRecord({ id: 'a'.repeat(CFG.maxIdLength + 1) })])
    await expectRejected('id 无效或与内置代理冲突', [validRecord({ id: 42 })])
  })

  it('name 无效（空白/非字符串/超长）：拒绝', async () => {
    await expectRejected('name 无效', [validRecord({ name: '   ' })])
    await expectRejected('name 无效', [validRecord({ name: 7 })])
    await expectRejected('name 无效', [validRecord({ name: '名'.repeat(CFG.maxNameLength + 1) })])
  })

  it('instructions 无效（空白/超字节）：拒绝', async () => {
    await expectRejected('instructions 无效', [validRecord({ instructions: '  ' })])
    await expectRejected('instructions 无效', [validRecord({ instructions: 5 })])
    const overBytes = '中'.repeat(Math.ceil(CFG.maxInstructionsBytes / 3) + 1)
    await expectRejected('instructions 无效', [validRecord({ instructions: overBytes })])
  })

  it('description 无效（非字符串/超长）：拒绝', async () => {
    await expectRejected('description 无效', [validRecord({ description: 7 })])
    await expectRejected('description 无效', [validRecord({ description: 'x'.repeat(CFG.maxDescriptionLength + 1) })])
  })

  it('tools 含非法工具名：拒绝（形态不合的名字不得借改坏的档进入运行环境）', async () => {
    // 形态真源 = customAgent.toolNamePattern：大写与连字符不在可绑定形态内
    await expectRejected('tools 含非法工具名', [validRecord({ tools: ['Not-A-Tool'] })])
    // 连字符与中文不在可绑定形态内（小写下划线标识符，或 mcp__<服务器>__<工具|*>）
    await expectRejected('tools 含非法工具名', [validRecord({ tools: ['read', 'not-a-tool'] })])
    await expectRejected('tools 含非法工具名', [validRecord({ tools: ['工具名'] })])
  })

  it('字符串列表字段形态非法或超上限：拒绝（tools / skills）', async () => {
    await expectRejected('tools 必须是字符串数组', [validRecord({ tools: 'read' })])
    await expectRejected('tools 必须是字符串数组', [validRecord({ tools: ['ok', 7] })])
    await expectRejected(`tools 超出长度上限`, [validRecord({
      tools: Array.from({ length: CFG.maxTools + 1 }, (_, i) => `tool_${i}`),
    })])
    await expectRejected('skills 必须是字符串数组', [validRecord({ skills: [1, 2] })])
    await expectRejected('skills 超出长度上限', [validRecord({
      skills: Array.from({ length: CFG.maxSkills + 1 }, (_, i) => `技能-${i}`),
    })])
  })

  it('model / scope 形态非法：拒绝', async () => {
    await expectRejected('model 必须是对象', [validRecord({ model: [] })])
    await expectRejected('model 必须是对象', [validRecord({ model: 7 })])
    await expectRejected('model.id 无效', [validRecord({ model: { id: 42 } })])
    await expectRejected('model.id 无效', [validRecord({ model: { id: '   ' } })])
    await expectRejected('scope 无效', [validRecord({ scope: 'everywhere' })])
  })

  it('已退役的 permissions / mcpTools 字段被读取侧忽略：不参与逐字段拒绝也不生效', async () => {
    // 权限矩阵退役后这两键不再有任何裁决点：写侧不因它们拒绝整份覆盖，
    // 归一记录里也不复现（用户手工残留的历史形态不得借保存入口洗白成生效授权）
    await seedRaw([validRecord({ permissions: { read: ['正文/'] }, mcpTools: true })])
    await saveCustomAgent(dir, draft({ id: 'my-agent' }) as never)

    const raw = JSON.parse(await readFile(customAgentsPath(dir), 'utf-8')) as { agents: Array<Record<string, unknown>> }
    const kept = raw.agents.find(item => item.id === 'ok-agent')!
    expect(kept).not.toHaveProperty('permissions')
    expect(kept).not.toHaveProperty('mcpTools')
  })

  it('metadata 形态非法（含时间戳非字符串）：拒绝', async () => {
    await expectRejected('metadata 必须是对象', [validRecord({ metadata: [] })])
    await expectRejected('metadata.createdAt 无效', [validRecord({ metadata: { createdAt: 12345 } })])
    await expectRejected('metadata.updatedAt 无效', [validRecord({ metadata: { updatedAt: 12345 } })])
  })

  it('重复 id 与数量超上限：拒绝整份覆盖（不让坏档借保存入口洗白）', async () => {
    await expectRejected('重复 id=ok-agent', [validRecord(), validRecord()])
    const overCount = Array.from({ length: CFG.maxCount + 1 }, (_, index) => validRecord({
      id: `agent-${String(index).padStart(3, '0')}`,
    }))
    await expectRejected('代理数量超出上限', overCount)
  })

  it('删除入口同样走严格读取：坏档下拒绝并保留原档', async () => {
    const content = JSON.stringify({ agents: [validRecord({ id: 'Bad_Id' })] })
    await writeFile(customAgentsPath(dir), content, 'utf-8')
    await expect(deleteCustomAgent(dir, 'ok-agent')).rejects.toThrow('自定义代理注册表损坏：id 无效或与内置代理冲突')
    expect(await readFile(customAgentsPath(dir), 'utf-8')).toBe(content)
  })

  it('注册表读盘故障（非 ENOENT）：拒绝并保留原因，原档不被覆盖', async () => {
    await seedRaw([validRecord()])
    mockReadFile.mockRejectedValueOnce(Object.assign(
      new Error('EACCES: permission denied'),
      { code: 'EACCES' },
    ))

    await expect(saveCustomAgent(dir, draft() as never)).rejects.toThrow('读取自定义代理注册表失败：EACCES: permission denied')
    // 读失败不得改写文件：原档仍在
    expect(JSON.parse(await readFile(customAgentsPath(dir), 'utf-8'))).toEqual({ agents: [validRecord()] })
  })
})

describe('写侧严格读取：合法记录的字段归一', () => {
  it('字符串列表逐项 trim、空白项剔除与缺省字段补齐：保存后按归一形态回写', async () => {
    // 严格写侧不做去重（宽容读取侧才去重）：'技能甲' 的重复项原样保留，只 trim 且丢纯空白
    await seedRaw([validRecord({
      skills: ['  技能甲  ', '   ', '技能甲', '  技能乙'],
      tools: ['  read  ', '   ', 'mcp__files__*'],
      model: { id: '  gpt-x  ' },
      description: '  说明  ',
      scope: 'list',
    })])

    const saved = await saveCustomAgent(dir, draft({ id: 'my-agent' }) as never)

    expect(saved.id).toBe('my-agent')
    const raw = JSON.parse(await readFile(customAgentsPath(dir), 'utf-8')) as { agents: Array<Record<string, unknown>> }
    const kept = raw.agents.find(item => item.id === 'ok-agent')!
    expect(kept.skills).toEqual(['技能甲', '技能甲', '技能乙'])
    expect(kept.tools).toEqual(['read', 'mcp__files__*'])
    expect(kept.model).toEqual({ id: 'gpt-x' })
    // 严格写侧 description 原样保留（只有超长才截断），与宽容读取侧的 slice/trim 口径不同
    expect(kept.description).toBe('  说明  ')
    expect(kept.scope).toBe('list')
    expect(kept.metadata).toEqual({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' })
  })

  it('缺省 metadata / model / tools / skills 按契约补齐（原记录不因缺字段被拒）', async () => {
    const { metadata: _omittedMeta, model: _omittedModel, ...bare } = validRecord()
    await seedRaw([bare])

    await saveCustomAgent(dir, draft() as never)

    const raw = JSON.parse(await readFile(customAgentsPath(dir), 'utf-8')) as { agents: Array<Record<string, unknown>> }
    const kept = raw.agents.find(item => item.id === 'ok-agent')!
    expect(kept.model).toEqual({ id: null })
    expect(kept.tools).toEqual([])
    expect(kept.skills).toEqual([])
    expect(typeof kept.metadata).toBe('object')
    expect(typeof (kept.metadata as Record<string, unknown>).createdAt).toBe('string')
  })

  it('saveCustomAgent 参数守卫文案来自 C().customAgent.messages（非法草稿不落盘）', async () => {
    await seedRaw([validRecord()])
    await expect(saveCustomAgent(dir, null as never)).rejects.toThrow(MESSAGES.invalidInput)
    await expect(saveCustomAgent(dir, draft({ name: '  ' }) as never)).rejects.toThrow(MESSAGES.invalidName)
  })
})
