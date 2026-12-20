/**
 * 自定义代理存储（src/main/fs/custom-agent-store.ts）单元测试
 *
 * 覆盖：
 * - save 新建归一（工具名形态过滤 isBindableToolName、scope 缺省 novel、metadata 时间戳落盘）；
 * - save 校验拒绝：内置 ID 占用、非法 ID 模式、空指令、重命名指向不存在 originalId；
 * - 重命名保留 createdAt、更新 updatedAt 与 id；
 * - delete 拒绝内置代理与不存在 ID；
 * - listCustomAgents 宽容读取：文件缺失按空、畸形条目跳过而整份清单不失效；
 * - findCustomAgent 缺失返回 null。
 *
 * 记录形态口径：tools 为自由名字符串数组（MCP 工具可用整台通配），permissions 与 mcpTools
 * 两个字段已随权限矩阵退役整体删除，本文件钉住「不再出现这两个字段」。
 *
 * 错误文案一律取自 C().customAgent.messages（真源 defaults/constants.json），不硬编码。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  clearCustomAgentModelRefs,
  listCustomAgents,
  saveCustomAgent,
  deleteCustomAgent,
  findCustomAgent,
  updateCustomAgentTools,
  removeSkillsFromCustomAgents,
  customAgentsPath,
} from '../../../src/main/fs/custom-agent-store'
import { C } from '../../../src/shared/app-config'
import { agentIds } from '../../../src/shared/types/agent'
import { isBindableToolName } from '../../../src/shared/tool-catalog'
import { rmWithRetry } from '../../helpers/cleanup'

const MESSAGES = C().customAgent.messages as Record<string, string>
const BUILTIN_ID = [...agentIds()][0]
// 合法工具名真源 = 出厂工具目录（labels 键集）：不硬编码工具名字面量
const VALID_TOOL = Object.keys(C().agents.toolLabels)[0]
/** 非法工具名（形态真源 = customAgent.toolNamePattern）：大写字母不在可绑定形态内 */
const INVALID_TOOL = 'Not-A-Tool'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-custom-agents-'))
  await mkdir(join(dir, C().paths.agentDir), { recursive: true })
})

afterEach(async () => {
  await rmWithRetry(dir)
})

afterAll(async () => {
  // 无模块级临时残留
})

function draft(overrides: Record<string, unknown> = {}) {
  return {
    id: 'my-agent',
    name: '我的代理',
    instructions: '你是测试代理。',
    ...overrides,
  }
}

describe('saveCustomAgent 新建与归一', () => {
  it('落盘记录含归一字段：非法工具名过滤、scope 缺省 novel、时间戳齐备', async () => {
    const saved = await saveCustomAgent(dir, draft({ tools: [VALID_TOOL, INVALID_TOOL], scope: 'bogus' }) as never)
    expect(saved.id).toBe('my-agent')
    expect(saved.tools).toEqual([VALID_TOOL])
    expect(saved.scope).toBe('novel')
    expect(saved.metadata.createdAt).toBeTruthy()
    expect(saved.metadata.updatedAt).toBe(saved.metadata.createdAt)
    const raw = JSON.parse(await readFile(customAgentsPath(dir), 'utf-8')) as { agents: Array<Record<string, unknown>> }
    expect(raw.agents).toHaveLength(1)
    expect(raw.agents[0].id).toBe('my-agent')
    // 权限矩阵退役：记录形态不再有 permissions / mcpTools 字段
    expect(raw.agents[0]).not.toHaveProperty('permissions')
    expect(raw.agents[0]).not.toHaveProperty('mcpTools')
  })

  it('拒绝占用内置代理 ID', async () => {
    await expect(saveCustomAgent(dir, draft({ id: BUILTIN_ID }) as never)).rejects.toThrow(MESSAGES.duplicateId)
  })

  it('domain 与 scope 组合矛盾拒绝落盘', async () => {
    await expect(saveCustomAgent(dir, draft({ domain: 'global', scope: 'novel' }) as never)).rejects.toThrow(MESSAGES.invalidInput)
    await expect(saveCustomAgent(dir, draft({ domain: 'global', scope: 'both' }) as never)).rejects.toThrow(MESSAGES.invalidInput)
    await expect(saveCustomAgent(dir, draft({ domain: 'novel', scope: 'list' }) as never)).rejects.toThrow(MESSAGES.invalidInput)
    expect(await listCustomAgents(dir)).toEqual([])
  })

  it('拒绝非法 ID 模式', async () => {
    await expect(saveCustomAgent(dir, draft({ id: 'Bad_Id' }) as never)).rejects.toThrow(MESSAGES.invalidId)
  })

  it('拒绝空白指令', async () => {
    await expect(saveCustomAgent(dir, draft({ instructions: '   ' }) as never)).rejects.toThrow(MESSAGES.invalidInstructions)
  })
})

describe('saveCustomAgent 重命名', () => {
  it('保留 createdAt 并更新 id', async () => {
    const first = await saveCustomAgent(dir, draft() as never)
    const renamed = await saveCustomAgent(dir, draft({ id: 'renamed-agent', name: '改名代理' }) as never, 'my-agent')
    expect(renamed.id).toBe('renamed-agent')
    expect(renamed.metadata.createdAt).toBe(first.metadata.createdAt)
    const agents = await listCustomAgents(dir)
    expect(agents.map(item => item.id)).toEqual(['renamed-agent'])
  })

  it('originalId 不存在时报 notFound', async () => {
    await expect(saveCustomAgent(dir, draft() as never, 'ghost')).rejects.toThrow(MESSAGES.notFound)
  })
})

describe('deleteCustomAgent', () => {
  it('拒绝删除内置代理', async () => {
    await expect(deleteCustomAgent(dir, BUILTIN_ID)).rejects.toThrow(MESSAGES.builtinDeleteRejected)
  })

  it('删除不存在 ID 报 notFound', async () => {
    await expect(deleteCustomAgent(dir, 'ghost')).rejects.toThrow(MESSAGES.notFound)
  })

  it('删除既有自定义代理后清单为空', async () => {
    await saveCustomAgent(dir, draft() as never)
    await deleteCustomAgent(dir, 'my-agent')
    expect(await listCustomAgents(dir)).toEqual([])
  })
})

describe('listCustomAgents 宽容读取', () => {
  it('文件缺失按空清单', async () => {
    expect(await listCustomAgents(dir)).toEqual([])
  })

  it('畸形条目跳过、合法条目保留', async () => {
    await writeFile(customAgentsPath(dir), JSON.stringify({
      agents: [
        { id: 'ok-agent', name: '合法', instructions: '指令' },
        { id: 'no-name', instructions: '指令' },
        'not-an-object',
      ],
    }), 'utf-8')
    const agents = await listCustomAgents(dir)
    expect(agents.map(item => item.id)).toEqual(['ok-agent'])
  })

  it('手工文件中的工具按形态过滤、非字符串条目剔除、缺省字段补齐', async () => {
    const cfg = C().customAgent
    await writeFile(customAgentsPath(dir), JSON.stringify({
      agents: [{
        id: 'handwritten',
        name: '手工代理',
        instructions: '指令',
        tools: [VALID_TOOL, INVALID_TOOL, 42, 'mcp__files__*'],
        skills: ['技能甲', null, '技能甲'],
        model: { id: '  ' },
        scope: 'everywhere',
        // 已退役的 permissions / mcpTools 键（手工写入的历史残留）：读取侧忽略，不得报错也不得生效
        permissions: { read: ['正文/', 7], write: 'not-array' },
        mcpTools: true,
        webTools: false,
        metadata: { createdAt: '2026-01-01T00:00:00.000Z' },
      }],
    }), 'utf-8')

    const [agent] = await listCustomAgents(dir)
    // 精确工具名与 MCP 整台通配都是合法绑定项；非法形态与非字符串条目被过滤
    expect(agent.tools).toEqual([VALID_TOOL, 'mcp__files__*'])
    expect(agent.skills).toEqual(['技能甲'])
    expect(agent.model).toEqual({ id: null })
    expect(agent.scope).toBe('novel')
    expect(agent).not.toHaveProperty('permissions')
    expect(agent).not.toHaveProperty('mcpTools')
    // 缺 updatedAt 补当前时间；createdAt 保留文件值
    expect(agent.metadata.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect(agent.metadata.updatedAt).toBeTruthy()
    expect(cfg.maxSkills).toBeGreaterThan(0)
  })

  it('写路径严格读取：非法 domain 拒绝整份注册表', async () => {
    await writeFile(customAgentsPath(dir), JSON.stringify({
      agents: [{ id: 'bad-domain', name: '坏领域', instructions: '指令', domain: 'stage' }],
    }), 'utf-8')
    await expect(updateCustomAgentTools(dir, 'bad-domain', [VALID_TOOL])).rejects.toThrow('自定义代理注册表损坏：domain 无效')
  })

  it('工具名形态裁决走 isBindableToolName 单一真源（工具目录里的名字恒为合法绑定项）', async () => {
    // 守卫钉住测试夹具本身：VALID_TOOL 若不是合法绑定项，下面的过滤断言会失去意义
    expect(isBindableToolName(VALID_TOOL)).toBe(true)
    expect(isBindableToolName(INVALID_TOOL)).toBe(false)
  })

  it('findCustomAgent 缺失返回 null', async () => {
    expect(await findCustomAgent(dir, 'ghost')).toBeNull()
  })

  it('findCustomAgent 命中返回记录，且与 delete 同口径 trim', async () => {
    await saveCustomAgent(dir, draft() as never)
    expect((await findCustomAgent(dir, 'my-agent'))?.id).toBe('my-agent')
    expect((await findCustomAgent(dir, '  my-agent  '))?.id).toBe('my-agent')
  })
})

describe('saveCustomAgent 上限与校验拒绝', () => {
  it('非对象草稿一律拒绝（不落盘）', async () => {
    await expect(saveCustomAgent(dir, null as never)).rejects.toThrow(MESSAGES.invalidInput)
    await expect(saveCustomAgent(dir, 'not-a-draft' as never)).rejects.toThrow(MESSAGES.invalidInput)
    expect(await listCustomAgents(dir)).toEqual([])
  })

  it('名称超长 / 指令字节数超限分别拒绝', async () => {
    const cfg = C().customAgent
    await expect(saveCustomAgent(dir, draft({ name: '名'.repeat(cfg.maxNameLength + 1) }) as never)).rejects.toThrow(MESSAGES.invalidName)
    const overBytes = '中'.repeat(Math.ceil(cfg.maxInstructionsBytes / 3) + 1)
    expect(Buffer.byteLength(overBytes, 'utf-8')).toBeGreaterThan(cfg.maxInstructionsBytes)
    await expect(saveCustomAgent(dir, draft({ instructions: overBytes }) as never)).rejects.toThrow(MESSAGES.invalidInstructions)
    expect(await listCustomAgents(dir)).toEqual([])
  })

  it('新建撞既有自定义 ID 拒绝；重命名撞他条 ID 亦拒绝', async () => {
    await saveCustomAgent(dir, draft() as never)
    await expect(saveCustomAgent(dir, draft() as never)).rejects.toThrow(MESSAGES.duplicateId)

    await saveCustomAgent(dir, draft({ id: 'second-agent', name: '第二' }) as never)
    // 重命名 second-agent → my-agent：originalId 存在但新 ID 撞他条
    await expect(saveCustomAgent(dir, draft(), 'second-agent')).rejects.toThrow(MESSAGES.duplicateId)
    expect((await listCustomAgents(dir)).map(item => item.id)).toEqual(['my-agent', 'second-agent'])
  })

  it('达到数量上限后拒绝新建，但不阻断既有条目的重命名', async () => {
    const cfg = C().customAgent
    for (let i = 0; i < cfg.maxCount; i++) {
      await saveCustomAgent(dir, draft({ id: `agent-${String(i).padStart(3, '0')}`, name: `代理${i}` }) as never)
    }
    expect(await listCustomAgents(dir)).toHaveLength(cfg.maxCount)
    await expect(saveCustomAgent(dir, draft({ id: 'one-more', name: '溢出' }) as never)).rejects.toThrow(MESSAGES.tooMany)

    const renamed = await saveCustomAgent(dir, draft({ id: 'agent-renamed', name: '改名' }) as never, 'agent-000')
    expect(renamed.id).toBe('agent-renamed')
    expect(renamed.metadata.createdAt).toBeTruthy()
  }, 60_000)

  it('保存时不做作用域裁剪：列表页专用工具按用户选择原样落盘', async () => {
    const saved = await saveCustomAgent(dir, draft({ tools: ['read', 'create_novel'] }) as never)
    expect(saved.tools).toEqual(['read', 'create_novel'])
    const listAgent = await saveCustomAgent(dir, draft({ id: 'list-agent', name: '列表代理', tools: ['read', 'create_novel'], scope: 'list' }) as never)
    expect(listAgent.tools).toEqual(['read', 'create_novel'])
  })

  it('落盘清单按 ID 排序，多条并存不互相覆盖', async () => {
    await saveCustomAgent(dir, draft({ id: 'zeta-agent', name: 'Z' }) as never)
    await saveCustomAgent(dir, draft({ id: 'alpha-agent', name: 'A' }) as never)

    const raw = JSON.parse(await readFile(customAgentsPath(dir), 'utf-8')) as { agents: Array<{ id: string }> }
    expect(raw.agents.map(item => item.id)).toEqual(['alpha-agent', 'zeta-agent'])
  })

  it('工具与非字符串技能条目归一：白名单过滤、去重、非字符串跳过', async () => {
    const cfg = C().customAgent
    const skills = Array.from({ length: cfg.maxSkills + 5 }, (_, i) => `技能-${i}`)
    const saved = await saveCustomAgent(dir, draft({
      tools: [VALID_TOOL, 'not-a-tool', 42],
      skills: [...skills, '技能-0'],
    }) as never)

    expect(saved.tools).toEqual([VALID_TOOL])
    // 上限截断：超出 maxSkills 的条目被丢弃（不报错）
    expect(saved.skills).toHaveLength(cfg.maxSkills)
    expect(saved.skills).toEqual(skills.slice(0, cfg.maxSkills))
  })
})

describe('deleteCustomAgent 参数守卫', () => {
  it('空白 ID 拒绝（与 find 同口径 trim 后判空）', async () => {
    await expect(deleteCustomAgent(dir, '   ')).rejects.toThrow(MESSAGES.invalidId)
    await expect(deleteCustomAgent(dir, null as never)).rejects.toThrow(MESSAGES.invalidId)
  })

  it('含首尾空白的 ID 与精确 ID 等价：删得掉也查得到', async () => {
    await saveCustomAgent(dir, draft() as never)
    await deleteCustomAgent(dir, ' my-agent ')
    expect(await findCustomAgent(dir, 'my-agent')).toBeNull()
  })
})

describe('updateCustomAgentTools（工具绑定的唯一写落点）', () => {
  it('成功：只改 tools 与 updatedAt，其余字段原样保留', async () => {
    const created = await saveCustomAgent(dir, draft({ tools: [VALID_TOOL], scope: 'list', temperature: 0.6 }) as never)
    const updated = await updateCustomAgentTools(dir, '  my-agent  ', [VALID_TOOL, 'mcp__files__*'])
    expect(updated.id).toBe('my-agent')
    expect(updated.tools).toEqual([VALID_TOOL, 'mcp__files__*'])
    expect(updated.scope).toBe('list')
    expect(updated.temperature).toBe(0.6)
    expect(updated.metadata.createdAt).toBe(created.metadata.createdAt)
    expect((await findCustomAgent(dir, 'my-agent'))?.tools).toEqual([VALID_TOOL, 'mcp__files__*'])
  })

  it('空白 ID → invalidId；不存在 → notFound', async () => {
    await expect(updateCustomAgentTools(dir, '   ', [VALID_TOOL])).rejects.toThrow(MESSAGES.invalidId)
    await expect(updateCustomAgentTools(dir, 'ghost', [VALID_TOOL])).rejects.toThrow(MESSAGES.notFound)
  })

  it('条目形态非法一律拒绝：非字符串 / 空白 / 非法工具名 / 重复', async () => {
    await saveCustomAgent(dir, draft() as never)
    await expect(updateCustomAgentTools(dir, 'my-agent', [42] as never)).rejects.toThrow(MESSAGES.invalidInput)
    await expect(updateCustomAgentTools(dir, 'my-agent', ['  '])).rejects.toThrow(MESSAGES.invalidInput)
    await expect(updateCustomAgentTools(dir, 'my-agent', [INVALID_TOOL])).rejects.toThrow(MESSAGES.invalidInput)
    await expect(updateCustomAgentTools(dir, 'my-agent', [VALID_TOOL, VALID_TOOL])).rejects.toThrow(MESSAGES.invalidInput)
    // 拒绝路径零副作用：原记录的工具清单不动
    expect((await findCustomAgent(dir, 'my-agent'))?.tools).toEqual([])
  })

  it('工具数超上限 → invalidInput', async () => {
    const cfg = C().customAgent
    await saveCustomAgent(dir, draft() as never)
    const over = Array.from({ length: cfg.maxTools + 1 }, (_, i) => `tool_${i}`)
    await expect(updateCustomAgentTools(dir, 'my-agent', over)).rejects.toThrow(MESSAGES.invalidInput)
  })

  it('工具更新不做作用域裁剪：记录内 tools 原样替换', async () => {
    await saveCustomAgent(dir, draft({ scope: 'novel' }) as never)
    const updated = await updateCustomAgentTools(dir, 'my-agent', ['read', 'create_novel'])
    expect(updated.tools).toEqual(['read', 'create_novel'])
  })
})

describe('clearCustomAgentModelRefs（模型集合消失时的悬空自选模型清理）', () => {
  it('只清命中条件的 model.id，保留温度与其它记录；无命中不写盘', async () => {
    await saveCustomAgent(dir, draft({
      id: 'hit-agent',
      name: '命中',
      modelId: 'retired-provider:m1',
      temperature: 0.7,
    }) as never)
    await saveCustomAgent(dir, draft({
      id: 'keep-agent',
      name: '保留',
      modelId: 'openai:gpt-x',
    }) as never)

    const cleared = await clearCustomAgentModelRefs(dir, modelId => modelId.startsWith('retired-provider:'))
    expect(cleared).toBe(1)
    const records = await listCustomAgents(dir)
    const hit = records.find(record => record.id === 'hit-agent')!
    expect(hit.model.id).toBeNull()
    // 温度与模型解耦：清引用不得抹掉代理的采样配置
    expect(hit.temperature).toBe(0.7)
    expect(records.find(record => record.id === 'keep-agent')!.model.id).toBe('openai:gpt-x')

    // 再次清理无命中：不重写文件（内容逐字不变）
    const before = await readFile(customAgentsPath(dir), 'utf-8')
    await expect(clearCustomAgentModelRefs(dir, modelId => modelId.startsWith('retired-provider:'))).resolves.toBe(0)
    expect(await readFile(customAgentsPath(dir), 'utf-8')).toBe(before)
  })
})

describe('removeSkillsFromCustomAgents（技能卸载/下线时摘除自定义代理引用）', () => {
  it('摘除命中技能引用并保留其余技能；无命中与空入参不写盘', async () => {
    await saveCustomAgent(dir, draft({ id: 'hit-agent', name: '命中', skills: ['alpha', 'beta'] }) as never)
    await saveCustomAgent(dir, draft({ id: 'keep-agent', name: '保留', skills: ['gamma'] }) as never)

    await expect(removeSkillsFromCustomAgents(dir, ['alpha'])).resolves.toBe(1)
    const records = await listCustomAgents(dir)
    expect(records.find(record => record.id === 'hit-agent')!.skills).toEqual(['beta'])
    expect(records.find(record => record.id === 'keep-agent')!.skills).toEqual(['gamma'])

    const before = await readFile(customAgentsPath(dir), 'utf-8')
    await expect(removeSkillsFromCustomAgents(dir, ['missing'])).resolves.toBe(0)
    await expect(removeSkillsFromCustomAgents(dir, [])).resolves.toBe(0)
    expect(await readFile(customAgentsPath(dir), 'utf-8')).toBe(before)
  })
})
