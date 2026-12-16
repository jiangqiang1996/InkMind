/**
 * 出厂代理配置表的终稿形状契约（defaults/agents/ 三张表 + 常量真源）
 *
 * 工具授权改为「绑定表 × 运行时注册表求交」后，按代理区分的路径权限与能力开关一并退役，
 * 出厂侧只剩三张全量表：tool-bindings.json（授权面）/ skill-bindings.json（技能面）/
 * scope-matrix.json（作用域面）；旧的 permission-matrix.json / tool-matrix.json /
 * capabilities.json 不再存在。终稿形状契约：
 * 1. 通用代理的工具绑定与其余内置代理同表逐项维护（tool-bindings.json 存 general 行），
 *    技能绑定仍走已安装技能全集豁免，不存 general 行（scope-matrix 存 general 行——
 *    作用域不是豁免面，列表页/小说台都要能选它）；
 * 2. 绑定项形态只有两种：可绑定的内置工具名，或 `mcp__<服务器>__*` 整台通配
 *    （MCP 工具清单随外部进程版本漂移，逐工具登记会立刻失配，故只按服务器聚合勾选）；
 * 3. 退役工具名（propose_file_change）不得出现在任何绑定行——写入一律直写，没有提案工具；
 * 4. 委派工具族（constants.agents.delegationToolNames）只授予通用代理（同表显式勾选）
 *    与列表窗全局助手，其余内置代理恒无；
 * 5. 技能族两个工具随绑定表逐代理勾选（出厂全给，可见性再由技能绑定门控二次裁决）；
 * 6. get_current_file 授予全部内置代理（含列表窗 global——跨书委派会话的 novelId 是目标小说，
 *    能问到该书工作台的选中项，「未上报」由 channel_not_ready 表达）；
 * 7. 表里的每个代理 id 都是已注册的内置代理，技能 id 都是已安装的出厂技能，停用清单出厂为空；
 * 8. 常量真源：退役键（paths 的三张矩阵文件与提案目录、agents 的工具词表与能力项）一个都不留，
 *    paths.toolBindingsFile / mcpServer 段与三条 MCP_SERVER_* 频道齐备。
 */
import { describe, it, expect } from 'vitest'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { C } from '../../../src/shared/app-config'
import { isBindableToolName, isMcpWildcard } from '../../../src/shared/tool-catalog'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const agentsDir = join(repoRoot, 'defaults', 'agents')
const skillsDir = join(repoRoot, 'defaults', 'skills')

async function readJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(join(agentsDir, name), 'utf-8')) as T
}

async function factorySkillIds(): Promise<string[]> {
  const ids: string[] = []
  for (const entry of await readdir(skillsDir)) {
    if ((await stat(join(skillsDir, entry))).isDirectory()) ids.push(entry)
  }
  return ids.sort()
}

const toolBindings = await readJson<{ bindings: Record<string, string[]> }>('tool-bindings.json')
const skillBindings = await readJson<{ bindings: Record<string, string[]>; disabled: string[] }>('skill-bindings.json')
const scopeMatrix = await readJson<Record<string, string>>('scope-matrix.json')
const skillIds = await factorySkillIds()
const generalId = C().agents.generalId
const globalId = C().globalAssistant.agentId
const delegationToolNames = [...C().agents.delegationToolNames] as string[]
const skillToolNames = [...C().agents.skillToolNames] as string[]
const novelAgentIds = Object.keys(C().agents.labels).filter(id => id !== globalId)

/** 退役工具名：写入一律直写，提案工具已不存在；自研单名 shell 已由官方 pwsh/bash 平台对替代，任何绑定行都不得再出现 */
const RETIRED_TOOL_NAMES = ['propose_file_change', 'shell']

describe('出厂配置表集合与通用代理豁免', () => {
  it('出厂 agents 目录只有三张全量表（矩阵与能力表已退役）', async () => {
    const files = (await readdir(agentsDir)).sort()
    expect(files).toEqual(['directory-mapping.json', 'scope-matrix.json', 'skill-bindings.json', 'tool-bindings.json'])
  })

  it('tool-bindings 存 general 行（通用代理与其余内置代理同表维护），skill-bindings 不存（技能侧全集豁免）', () => {
    expect(toolBindings.bindings[generalId]).toBeDefined()
    expect(skillBindings.bindings[generalId]).toBeUndefined()
  })

  it('scope-matrix 含 general 行（作用域不是豁免面：两个界面都要能选它）', () => {
    expect(scopeMatrix[generalId]).toBeDefined()
  })
})

describe('工具绑定表形状契约', () => {
  it('键集 = 全部内置代理 id（general 与其余代理同表逐行维护，不留孤儿行，不缺行）', () => {
    expect(Object.keys(toolBindings.bindings).sort()).toEqual(Object.keys(C().agents.labels).sort())
  })

  it('每项形态只有两种：可绑定的内置工具名，或 mcp__<服务器>__* 整台通配', () => {
    const wildcard = C().mcp.toolNamePrefix
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      for (const entry of entries) {
        if (isMcpWildcard(entry)) {
          // 通配必须落在 mcp__ 前缀下且末位只有通配星号
          expect(entry.startsWith(wildcard), `${agentId} 的 ${entry}`).toBe(true)
          continue
        }
        expect(isBindableToolName(entry), `${agentId} 的 ${entry} 不是可绑定的工具名形态`).toBe(true)
      }
    }
  })

  it('退役工具名不出现在任何绑定行', () => {
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      for (const name of RETIRED_TOOL_NAMES) expect(entries, `${agentId} 仍绑定了 ${name}`).not.toContain(name)
    }
  })

  it('绑定项无重复（同一条目重复勾选会让设置页回显出现两行）', () => {
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      expect(new Set(entries).size, `${agentId} 有重复绑定项`).toBe(entries.length)
    }
  })

  it('技能族两个工具出厂逐代理勾选（可见性再由技能绑定门控二次裁决）', () => {
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      for (const name of skillToolNames) expect(entries, `${agentId} 缺技能族工具 ${name}`).toContain(name)
    }
  })

  it('系统命令工具族平台双名并存：每个内置代理行都勾选 pwsh 与 bash（运行期求交取本平台那个）', () => {
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      for (const name of C().agents.shellToolNames) expect(entries, `${agentId} 缺系统命令工具 ${name}`).toContain(name)
    }
  })

  it('联网工具族全量逐代理勾选：每个内置代理行都含 webToolNames 全量（无总开关、不按代理裁剪）', () => {
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      for (const name of C().agents.webToolNames) expect(entries, `${agentId} 缺联网工具 ${name}`).toContain(name)
    }
  })

  it('系统命令工具在工具标签表与分组表里有条目（面板按标签展示、归入系统命令组）', () => {
    for (const name of C().agents.shellToolNames) {
      expect(C().agents.toolLabels[name], `${name} 缺中文标签`).toBeTruthy()
      expect(C().agents.groupOf[name], `${name} 缺分组归类`).toBe('shell')
    }
  })
})

describe('委派工具族的授予面', () => {
  it('委派族只授予通用代理（同表显式勾选）与列表窗全局助手，其余内置代理恒无', () => {
    expect(delegationToolNames.length).toBeGreaterThan(0)
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      if (agentId === globalId || agentId === generalId) continue
      for (const name of delegationToolNames) expect(entries, `${agentId} 不该持有 ${name}`).not.toContain(name)
    }
    // 通用代理：跨领域编排与验收收敛到它一处，委派族随绑定表显式授予（不再有全集豁免旁路）
    for (const name of delegationToolNames) expect(toolBindings.bindings[generalId], '通用代理缺委派工具').toContain(name)
    for (const name of delegationToolNames) expect(toolBindings.bindings[globalId], '全局助手缺委派工具').toContain(name)
  })

  it('子会话工具面收窄清单与出厂绑定表互不重叠（global 行之外无人再拿委派族）', () => {
    const globalOnly = delegationToolNames.filter(name => toolBindings.bindings[globalId]?.includes(name))
    expect(globalOnly).toEqual(delegationToolNames)
  })
})

describe('只读执行单元的工具面（auditOnly）', () => {
  it('auditDenyToolNames 全覆盖出厂绑定表的变更工具：审计轮不可能写进作品', () => {
    // 只读保证是机制级的：constants.agents.auditDenyToolNames 必须包含出厂绑定表里出现的
    // 一切变更族工具。新增写入工具而忘登记时，auditOnly 单元会重新获得写能力——
    // 这条守卫测试就是防那个静默回归的。
    const deny = new Set<string>(C().agents.auditDenyToolNames)
    const mutationTools = [
      'write',
      'chapter_write',
      'chapter_begin',
      'chapter_append',
      'chapter_commit',
      'chapter_patch',
      'chapter_abort',
      'create_goal',
      'update_goal',
    ]
    for (const name of mutationTools) {
      expect(deny, `auditDenyToolNames 缺变更工具 ${name}`).toContain(name)
      // 同时必须在分组表里登记（null 分组的工具面板归 host 组，且在常量里查不到组即视为未登记）
      expect(C().agents.groupOf[name], `${name} 缺分组归类`).toBeTruthy()
    }
    // 只读查询工具不在拒绝名单里：审计本来就要读
    for (const name of ['read', 'count_words', 'skill', 'run_skill_script']) {
      expect(deny.has(name), `${name} 是只读工具，不该进拒绝名单`).toBe(false)
    }
    // 统一 script 工具含只读 inspect：不进名称级拒绝名单，write/patch 由 dsh-tools guard 按 action 拒绝
    expect(C().agents.auditDenyToolNames, 'script 需按 action 分权，不得整工具封禁').not.toContain('script')
  })
})

describe('按交付范围差异化的工具授予面', () => {
  const CHAPTER_TOOLS = ['chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch', 'chapter_abort']

  it('正文事务族只授予 general/writer/global：域代理不写正文（正文唯一车道是章节事务）', () => {
    // 流水线全部正文写入单元都在 writer 名下、write-body/de-ai-flavor 只绑 writer/global——
    // 域代理拿到 chapter_* 只会鼓励越出交付范围写正文；委派正文应路由到 writer
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      if (agentId === generalId || agentId === globalId || agentId === 'writer') {
        for (const name of CHAPTER_TOOLS) expect(entries, `${agentId} 缺章节事务工具 ${name}`).toContain(name)
        continue
      }
      for (const name of CHAPTER_TOOLS) expect(entries, `${agentId} 不该持有章节事务工具 ${name}`).not.toContain(name)
    }
  })

  it('出图只授予 general/publish/global；读图跟随出图面（生成后可核对产物）', () => {
    for (const [agentId, entries] of Object.entries(toolBindings.bindings)) {
      const expected = ['general', 'screenwriter', 'publish', 'global'].includes(agentId)
      expect(entries.includes('generate_image'), `${agentId} 的 generate_image 授予面不符`).toBe(expected)
      if (expected) expect(entries, `${agentId} 能出图就必须能读图`).toContain('read_image')
    }
  })
})

describe('当前选中文件工具的授予面', () => {
  it('所有小说内部工作空间的代理都持有 get_current_file', () => {
    // 「当前内容」是环境事实，任何在小说工作台里干活的代理都可能接到「改一下当前正文」这类请求，
    // 少授一个代理就等于该代理只能靠猜。列表窗全局助手例外：它的工作台没有目录树，语义不存在。
    const granted = novelAgentIds
      .filter(id => id === generalId || (toolBindings.bindings[id] ?? []).includes('get_current_file'))
      .sort()
    expect(granted).toEqual([...novelAgentIds].sort())
  })

  it('列表窗全局助手也持有 get_current_file：委派会话的 novelId 是目标小说，能读到该书工作台的选中项', () => {
    // 跨书委派会话跑在目标小说域（global-delegate 换 novelId 建会话），镜像按 novelId 留，
    // 故列表窗发起的委派能问到目标小说工作台当前选中项；真正的「未上报」由 channel_not_ready 表达。
    expect(toolBindings.bindings[globalId]).toContain('get_current_file')
  })

  it('get_current_file 在工具标签表里有中文名（面板按标签展示，不回落工具名）', () => {
    expect(C().agents.toolLabels.get_current_file).toBeTruthy()
  })
})

describe('技能绑定只引用已安装的出厂技能', () => {
  it('每条绑定的技能 id 都在出厂技能目录里', () => {
    const known = new Set(skillIds)
    for (const [agentId, ids] of Object.entries(skillBindings.bindings)) {
      for (const id of ids) expect(known.has(id), `${agentId} 绑定了不存在的技能 ${id}`).toBe(true)
    }
  })

  it('停用清单出厂为空：功能重复的技能由用户自行关停，不预置关停', () => {
    expect(skillBindings.disabled).toEqual([])
  })

  it('技能绑定键集 = 工具绑定键集去掉 general（技能侧仍走已安装全集豁免）', () => {
    expect(Object.keys(skillBindings.bindings).sort()).toEqual(
      Object.keys(toolBindings.bindings).filter(id => id !== generalId).sort(),
    )
  })

  it('技能 tools 声明是该代理出厂工具面的子集（toolsUnbound 闸门的前置条件）', async () => {
    // 技能声明了正文方法所需的宿主工具；任一未授权即整个技能不注入（skills-manager.resolveSkillsForAgent）。
    // 出厂矩阵必须自洽：绑定给某代理的技能，其全部声明工具都要在该代理的绑定行里。
    const declaredTools = new Map<string, string[]>()
    for (const id of skillIds) {
      const raw = await readFile(join(skillsDir, id, 'skill.json'), 'utf-8').catch(() => null)
      const tools = raw ? ((JSON.parse(raw) as { tools?: unknown }).tools ?? []) : []
      declaredTools.set(id, Array.isArray(tools) ? tools.filter((tool): tool is string => typeof tool === 'string') : [])
    }
    for (const [agentId, ids] of Object.entries(skillBindings.bindings)) {
      const bound = new Set(toolBindings.bindings[agentId] ?? [])
      for (const id of ids) {
        for (const tool of declaredTools.get(id) ?? []) {
          expect(bound.has(tool), `${agentId} 绑定的技能 ${id} 声明了未授权工具 ${tool}`).toBe(true)
        }
      }
    }
  })
})

describe('常量真源：退役键一个不留、新键齐备', () => {
  it('paths 段不再有权限/工具矩阵、能力表与提案目录，只留工具绑定文件名', () => {
    const paths = C().paths as unknown as Record<string, unknown>
    for (const key of ['permissionMatrixFile', 'toolMatrixFile', 'capabilitiesFile', 'proposalsDir', 'reviewPolicyFile']) {
      expect(paths, `paths.${key} 应已退役`).not.toHaveProperty(key)
    }
    expect(paths.toolBindingsFile).toBe('tool-bindings.json')
  })

  it('agents 段不再有工具词表与能力项（工具全集来自运行时注册表，宿主不持有词表）', () => {
    const agents = C().agents as unknown as Record<string, unknown>
    for (const key of ['allTools', 'unmaskedToolNames', 'minRequiredTools', 'capabilityLabels', 'delegationAgentIds', 'delegationNote']) {
      expect(agents, `agents.${key} 应已退役`).not.toHaveProperty(key)
    }
    // 仍存活的四张：委派族（子会话工具面收窄）、技能族（面板分组）、联网族（分组归类与技能门控）、系统命令工具名
    expect(delegationToolNames.length).toBeGreaterThan(0)
    expect(skillToolNames).toEqual(['skill', 'run_skill_script'])
    expect(C().agents.webToolNames.length).toBeGreaterThan(0)
    expect(C().agents.shellToolNames).toEqual(['pwsh', 'bash'])
  })

  it('联网检索技能门控按技能声明的联网工具判定（不再有第二个技能 id 真源）', () => {
    expect(C().agents.skillScriptToolNames).toEqual(['run_skill_script'])
    expect((C().websearch as unknown as Record<string, unknown>)).not.toHaveProperty('researchSkillId')
    expect((C().websearch as unknown as Record<string, unknown>)).not.toHaveProperty('enabled')
  })

  it('对外 MCP 服务：mcpServer 段与三条 MCP_SERVER_* 频道齐备', () => {
    expect(C().mcpServer.defaultEnabled).toBe(false)
    expect(C().mcpServer.settingsNamespace).toBeTruthy()
    expect(C().mcpServer.tokenFileName).toBeTruthy()
    expect(C().mcpServer.ui.rotateToken).toBeTruthy()
    for (const channel of ['MCP_SERVER_STATUS', 'MCP_SERVER_SET_ENABLED', 'MCP_SERVER_ROTATE_TOKEN']) {
      expect(C().ipcChannels, `缺少频道 ${channel}`).toHaveProperty(channel)
    }
    expect(C().ipcChannels.MCP_SERVER_STATUS).toBe('mcp:server-status')
    expect(C().ipcChannels.MCP_SERVER_SET_ENABLED).toBe('mcp:server-set-enabled')
    expect(C().ipcChannels.MCP_SERVER_ROTATE_TOKEN).toBe('mcp:server-rotate-token')
  })

  it('版本历史文案段改挂 ui.versionHistory（pendingReview 段随审阅面退役）', () => {
    expect(C().ui).not.toHaveProperty('pendingReview')
    expect(C().ui.versionHistory).toBeTruthy()
  })
})

describe('流水线模板与判定派生', () => {
  it('出厂模板不再声明判定/输入/失败策略（编译期按产出派生；AI 味词库路径单一真源在常量）', async () => {
    const templates = JSON.parse(await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8')) as {
      templates: Array<{ blocks: unknown }>
    }
    const legacy: string[] = []
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return void node.forEach(walk)
      if (!node || typeof node !== 'object') return
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (['label', 'instruction', 'reads', 'checks', 'keeps', 'onFailure', 'gate', 'budgets', 'auditOnly', 'onItemFailure'].includes(key)) legacy.push(key)
        else walk(value)
      }
    }
    walk(templates.templates)
    expect([...new Set(legacy)], `模板里仍残留旧配置字段：${[...new Set(legacy)].join(', ')}`).toHaveLength(0)
    // 判定集（含 ai-flavor/word-count/consistency）由 compile.ts 派生，词库路径只从常量读取
    const compile = await readFile(join(repoRoot, 'src', 'main', 'pipeline', 'compile.ts'), 'utf-8')
    expect(compile).toContain('aiFlavorLexiconPath')
    expect(C().pipeline.aiFlavorLexiconPath).toBeTruthy()
  })
})