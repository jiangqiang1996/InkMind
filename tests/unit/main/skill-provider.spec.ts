/**
 * 技能提供方官方契约（src/main/skills/skill-provider.ts）：
 * get() 对目录形态技能返回 resourceBase（directory 形态 = 技能包目录绝对路径）——
 * 官方 renderSkillContent 据此向模型公布技能基目录，SKILL.md 内 references/
 * 引用文件按基目录解析后经 read 工具读取；单文件形态无包目录，省略 resourceBase；
 * 未绑定技能 get 返回 undefined（绑定是可见性单一真源，与 list 同口径）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInkMindSkillProvider, invalidateSkillCatalog, type InkSkillCandidate } from '../../../src/main/skills/skill-provider'
import { C } from '../../../src/shared/app-config'
import { setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { rmWithRetry } from '../../helpers/cleanup'

let workDir: string
let agentDir: string
let skillsDir: string

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-skill-provider-'))
  agentDir = join(workDir, '.inkmind')
  skillsDir = join(agentDir, 'skills')
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await mkdir(skillsDir, { recursive: true })
  await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: { 'novel-writer': ['alpha', 'solo'], 'novel-general': ['alpha', 'solo', 'ghost'] } }), 'utf-8')
  // 工具绑定表：writer 勾了一个联网工具（联网检索技能据此解封），reader 只勾读写
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: { 'novel-writer': ['read', 'write', 'web_search'], 'novel-research': ['read', 'write'] },
  }), 'utf-8')
  // 目录形态技能（带 references 引用文件）
  await mkdir(join(skillsDir, 'alpha', 'references'), { recursive: true })
  await writeFile(join(skillsDir, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 阿尔法技能\n---\n\n正文指令', 'utf-8')
  await writeFile(join(skillsDir, 'alpha', 'references', '词库.md'), '词条内容', 'utf-8')
  // 单文件形态技能
  await writeFile(join(skillsDir, 'solo.md'), '单文件指令', 'utf-8')
  // 未绑定技能（writer 绑定清单外）
  await mkdir(join(skillsDir, 'ghost'), { recursive: true })
  await writeFile(join(skillsDir, 'ghost', 'SKILL.md'), '幽灵指令', 'utf-8')
})

afterEach(async () => {
  await rmWithRetry(workDir)
})

function makeAgent(agentId = 'novel-writer', allowedTools: string[] = ['skill', 'run_skill_script'], novelId = 'n'): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId,
    cwd: workDir,
    agentDir,
    scope: { novelId, sessionId: 's', taskId: 't', hostSurface: novelId === C().globalAssistant.sessionId ? 'list' : 'novel' },
    // 授权面 = 绑定表 × 运行时注册表求交后的工具名清单（按代理区分的路径范围已退役）
    allowedTools,
  })
  return agent
}

function candidateOf(name: string): InkSkillCandidate {
  return {
    name,
    description: `${name} 描述`,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'custom',
    rank: 100,
    provider: 'inkmind',
  }
}

describe('invalidateSkillCatalog 目录失效入口', () => {
  // 本 describe 必须位于文件最前：注册前语义只在尚无工厂调用的模块实例上成立
  it('注册前调用无副作用；注册后每次调用转发到官方注册表控制面', () => {
    // 未注册（模块级控制面为空）时调用不得抛错，也不得妨碍后续注册
    expect(() => invalidateSkillCatalog()).not.toThrow()

    const invalidate = vi.fn()
    createInkMindSkillProvider({ invalidate })
    invalidateSkillCatalog()
    invalidateSkillCatalog()
    expect(invalidate).toHaveBeenCalledTimes(2)
  })
})

describe('skill-provider get() resourceBase 契约', () => {
  it('目录形态技能返回 resourceBase directory（技能包目录绝对路径）', async () => {
    const provider = createInkMindSkillProvider({ invalidate() {} })
    const agent = makeAgent()
    const candidates = await provider.list({ scope: agent })
    expect(candidates.map(c => c.name).sort()).toEqual(['alpha', 'solo'])
    const def = await provider.get(candidates.find(c => c.name === 'alpha')!, { scope: agent })
    expect(def?.resourceBase).toEqual({ kind: 'directory', path: join(skillsDir, 'alpha') })
    expect(def?.content).toContain('正文指令')
  })

  it('单文件形态技能省略 resourceBase（无包目录）', async () => {
    const provider = createInkMindSkillProvider({ invalidate() {} })
    const agent = makeAgent()
    const def = await provider.get(candidateOf('solo'), { scope: agent })
    expect(def).toBeTruthy()
    expect(def?.resourceBase).toBeUndefined()
    expect(def?.content).toBe('单文件指令')
  })

  it('列表页会话加载技能追加路径前缀说明（小说相对路径需加 <小说目录>/）', async () => {
    const provider = createInkMindSkillProvider({ invalidate() {} })
    const agent = makeAgent('novel-writer', ['skill', 'run_skill_script'], C().globalAssistant.sessionId)
    const def = await provider.get(candidateOf('alpha'), { scope: agent })
    expect(def?.content).toContain(C().dsh.skillCatalog.listSurfacePathNote)
  })

  it('web-research 随该代理的联网工具绑定发布：已绑联网工具时目录内可见', async () => {
    await mkdir(join(skillsDir, 'web-research'), { recursive: true })
    await writeFile(join(skillsDir, 'web-research', 'SKILL.md'), '联网技能正文', 'utf-8')
    await writeFile(join(skillsDir, 'web-research', 'skill.json'), JSON.stringify({ tools: ['read', 'web_search'] }), 'utf-8')
    await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: { 'novel-writer': ['web-research'] } }), 'utf-8')
    const provider = createInkMindSkillProvider({ invalidate() {} })
    // beforeEach 的工具绑定表给 writer 勾了 web_search → 技能绑定即发布（无全局总开关）
    const agent = makeAgent('novel-writer', ['skill', 'run_skill_script', 'read', 'write', 'web_search'])
    expect((await provider.list({ scope: agent })).map(candidate => candidate.name)).toEqual(['web-research'])
    expect(await provider.get(candidateOf('web-research'), { scope: agent })).toBeTruthy()
  })

  it('该代理未绑定联网工具时 web-research 不进目录（get 同样取不到）', async () => {
    await mkdir(join(skillsDir, 'web-research'), { recursive: true })
    await writeFile(join(skillsDir, 'web-research', 'SKILL.md'), '联网技能正文', 'utf-8')
    await writeFile(join(skillsDir, 'web-research', 'skill.json'), JSON.stringify({ tools: ['read', 'web_search'] }), 'utf-8')
    // reader 的工具绑定只有读写：webToolsUnbound 命中，技能不发布（避免引导模型调用不可见工具）
    await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: { 'novel-research': ['web-research'] } }), 'utf-8')
    const provider = createInkMindSkillProvider({ invalidate() {} })
    const agent = makeAgent('reader', ['skill', 'run_skill_script', 'read', 'write'])
    expect((await provider.list({ scope: agent })).map(candidate => candidate.name)).not.toContain('web-research')
    expect(await provider.get(candidateOf('web-research'), { scope: agent })).toBeUndefined()
  })

  it('未绑定技能 get 返回 undefined（list 目录亦不出现）', async () => {
    const provider = createInkMindSkillProvider({ invalidate() {} })
    const agent = makeAgent()
    expect(await provider.get(candidateOf('ghost'), { scope: agent })).toBeUndefined()
    const candidates = await provider.list({ scope: agent })
    expect(candidates.some(c => c.name === 'ghost')).toBe(false)
  })

  it('通用代理按显式绑定加载技能，目录形态带 resourceBase', async () => {
    const provider = createInkMindSkillProvider({ invalidate() {} })
    const agent = makeAgent('novel-general')
    const def = await provider.get(candidateOf('ghost'), { scope: agent })
    expect(def?.resourceBase).toEqual({ kind: 'directory', path: join(skillsDir, 'ghost') })
  })
})

describe('候选过滤与无身份会话', () => {
  it('无 scope（纯模型会话）时 list 返回空目录、get 返回 undefined', async () => {
    const provider = createInkMindSkillProvider({ invalidate() {} })
    // 观察方缺失或非对象：无代理身份 → 不返回任何候选（技能对该会话彻底不存在）
    expect(await provider.list({})).toEqual([])
    expect(await provider.list({ scope: 42 })).toEqual([])
    expect(await provider.get(candidateOf('alpha'), {})).toBeUndefined()
    expect(await provider.get(candidateOf('alpha'), { scope: 'not-an-agent' })).toBeUndefined()
  })

  it('非 kebab 名与空白描述候选被过滤，同批合法技能不被连坐', async () => {
    // 目录名通过 skillIdPattern（可枚举）但不是 kebab：官方注册表会整批抛错，须在返回前剔除
    await mkdir(join(skillsDir, 'Bad_Skill'), { recursive: true })
    await writeFile(join(skillsDir, 'Bad_Skill', 'SKILL.md'), '---\nname: 大写技能\ndescription: 有描述\n---\n\n正文', 'utf-8')
    // skill.json 描述为纯空白：候选描述 trim 后为空，同样不进入候选
    await mkdir(join(skillsDir, 'blank-desc'), { recursive: true })
    await writeFile(join(skillsDir, 'blank-desc', 'skill.json'), JSON.stringify({ id: 'blank-desc', name: '空描述技能', description: '   ' }), 'utf-8')
    await writeFile(join(skillsDir, 'blank-desc', 'SKILL.md'), '正文', 'utf-8')

    const provider = createInkMindSkillProvider({ invalidate() {} })
    // 通用代理也只消费显式绑定；ghost 在 beforeEach 的 general 绑定中
    const candidates = await provider.list({ scope: makeAgent('novel-general') })
    // 被剔除的只有上面两个非法候选
    expect(candidates.map(candidate => candidate.name)).toEqual(['alpha', 'ghost', 'solo'])
  })
})
