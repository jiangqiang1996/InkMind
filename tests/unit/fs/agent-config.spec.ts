/**
 * 代理配置（src/main/fs/agent-config.ts）单元测试
 *
 * 覆盖：
 * - effectiveToolBindings/effectiveSkillBindings/effectiveDirectoryMapping
 *   的缺失/损坏/顶层形状无效回退出厂（console.warn 留痕）与工作空间全量文件真源语义；
 * - normalize 剔除畸形条目（非字符串数组元素/非数组值）与通用代理行（走注册表全集豁免）；
 * - effectiveDirectoryMapping 丢弃未知或非法 agentId 条目；
 * - persist* 全量落盘形状（tool-bindings 与 skill-bindings 同为包 { bindings }）。
 *
 * 出厂捆绑经 INKMIND_DEFAULTS_DIR 注入受控临时目录（builtin-defaults 第一优先级）；
 * 模块级目录缓存只缓存路径不缓存内容，基线失败用例通过改写捆绑文件内容驱动。
 * 文件名一律取自 C().paths，不硬编码业务常量。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  effectiveToolBindings,
  effectiveSkillBindings,
  effectiveDisabledSkills,
  effectiveDirectoryMapping,
  persistToolBindings,
  persistSkillBindings,
  persistDisabledSkills,
} from '../../../src/main/fs/agent-config'
import { C } from '../../../src/shared/app-config'
import { agentIds, type AgentId } from '../../../src/shared/types/agent'
import { rmWithRetry } from '../../helpers/cleanup'

// ── 出厂捆绑 fixture（INKMIND_DEFAULTS_DIR 注入；须在首次出厂读取前设置）────
const bundleDir = await mkdtemp(join(tmpdir(), 'inkmind-agent-config-bundle-'))
process.env.INKMIND_DEFAULTS_DIR = bundleDir
await mkdir(join(bundleDir, C().paths.agentDir), { recursive: true })
// 常量锚点文件（resolveBundledDefaultsDir 的探测锚点；env 注入路径虽不校验仍按真源结构放置）
await writeFile(join(bundleDir, 'constants.json'), '{}', 'utf-8')

/** 出厂工具绑定内容（readBundledToolBindings 严格校验：bindings 必须是对象、条目必须是字符串数组） */
const FACTORY_TOOL_BINDINGS = { bindings: { writer: ['read', 'write'] } }
const FACTORY_BINDINGS = { bindings: { writer: ['factory-skill'] } }

/** 取一个真实代理 ID（agentIds() 真源派生，不硬编码） */
// 取 general 之外的首个内置代理：技能侧 general 走全集豁免（技能绑定文件不存其行），
// 工具绑定侧 general 与其余代理同表维护（另见 effectiveToolBindings 的保留用例）
const KNOWN_AGENT = [...agentIds()].find(id => id !== C().agents.novelGeneralId) as AgentId
const FACTORY_MAPPING = { novel: { '正文/': KNOWN_AGENT }, screenplay: {} }

async function writeBundleFile(fileName: string, content: unknown): Promise<void> {
  await writeFile(join(bundleDir, C().paths.agentDir, fileName), JSON.stringify(content), 'utf-8')
}

/** 写入全部出厂捆绑文件合法内容（fixture 初始化） */
async function restoreBundle(): Promise<void> {
  await writeBundleFile(C().paths.toolBindingsFile, FACTORY_TOOL_BINDINGS)
  await writeBundleFile(C().paths.skillBindingsFile, FACTORY_BINDINGS)
  await writeBundleFile(C().paths.directoryMappingFile, FACTORY_MAPPING)
}
await restoreBundle()

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-agent-config-'))
  // 回退/丢弃路径均有 console.warn|error|info 留痕；静音避免污染输出（行为经返回值与调用断言）
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(dir)
})

afterAll(async () => {
  // 还原进程环境并清理 fixture：同一 worker 中后续文件仍需按 env 解析真实捆绑目录
  delete process.env.INKMIND_DEFAULTS_DIR
  await rm(bundleDir, { recursive: true, force: true })
})

/** 写入工作空间 <dir>/agents/<fileName>；raw 给定原始文本（含非法 JSON）时原样落盘 */
async function writeAgentFile(fileName: string, content: unknown, raw?: string): Promise<string> {
  const file = join(dir, C().paths.agentDir, fileName)
  await mkdir(join(dir, C().paths.agentDir), { recursive: true })
  await writeFile(file, raw ?? JSON.stringify(content), 'utf-8')
  return file
}

describe('effectiveToolBindings', () => {
  it('工作空间文件存在且合法时以文件为真源，剔除畸形条目并保留 general 行', async () => {
    // general 与其余内置代理同表维护：绑定表是工具能力的唯一真源，读取层删该行 = 通用代理零工具
    await writeAgentFile(C().paths.toolBindingsFile, {
      bindings: {
        [KNOWN_AGENT]: ['read', 42],
        坏条目: '不是数组',
        [C().agents.novelGeneralId]: ['read'],
      },
    })
    await expect(effectiveToolBindings(dir)).resolves.toEqual({
      [KNOWN_AGENT]: ['read'],
      [C().agents.novelGeneralId]: ['read'],
    })
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('文件缺失时告警并回退出厂工具绑定', async () => {
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS.bindings)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('工具绑定缺失/损坏'), C().paths.toolBindingsFile
    )
  })

  it('JSON 损坏时与缺失同口径回退出厂', async () => {
    await writeAgentFile(C().paths.toolBindingsFile, null, '{ 损坏的 json')
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS.bindings)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('工具绑定缺失/损坏'), C().paths.toolBindingsFile
    )
  })

  it('顶层形状无效（bindings 为数组/字符串/缺键）时告警并回退出厂', async () => {
    await writeAgentFile(C().paths.toolBindingsFile, [], '[]')
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS.bindings)
    await writeAgentFile(C().paths.toolBindingsFile, null, '"顶层字符串"')
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS.bindings)
    await writeAgentFile(C().paths.toolBindingsFile, { bindings: [1, 2] })
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS.bindings)
    await writeAgentFile(C().paths.toolBindingsFile, {})
    await expect(effectiveToolBindings(dir)).resolves.toEqual(FACTORY_TOOL_BINDINGS.bindings)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('工具绑定缺失/损坏'), C().paths.toolBindingsFile
    )
  })
})

describe('effectiveSkillBindings', () => {
  it('工作空间文件存在且合法时取 bindings 键为真源，general 行按豁免口径剔除', async () => {
    // 技能侧 general 走已安装技能全集豁免（skills-manager 的 general 分支）：
    // 文件里出现 general 行按普通代理处理并在归一器剔除，避免与豁免口径双写漂移
    await writeAgentFile(C().paths.skillBindingsFile, {
      bindings: { [KNOWN_AGENT]: ['sk-1', null], 坏条目: '不是数组', [C().agents.novelGeneralId]: ['sk-1'] },
    })
    await expect(effectiveSkillBindings(dir)).resolves.toEqual({ [KNOWN_AGENT]: ['sk-1'] })
  })

  it('文件缺失或无 bindings 键时告警并回退出厂绑定', async () => {
    await expect(effectiveSkillBindings(dir)).resolves.toEqual(FACTORY_BINDINGS.bindings)
    await writeAgentFile(C().paths.skillBindingsFile, {})
    await expect(effectiveSkillBindings(dir)).resolves.toEqual(FACTORY_BINDINGS.bindings)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('技能绑定缺失/损坏'), C().paths.skillBindingsFile
    )
  })

  it('bindings 为字符串/数组等无效形状时回退出厂', async () => {
    await writeAgentFile(C().paths.skillBindingsFile, { bindings: '不是对象' })
    await expect(effectiveSkillBindings(dir)).resolves.toEqual(FACTORY_BINDINGS.bindings)
    await writeAgentFile(C().paths.skillBindingsFile, { bindings: [] })
    await expect(effectiveSkillBindings(dir)).resolves.toEqual(FACTORY_BINDINGS.bindings)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('技能绑定缺失/损坏'), C().paths.skillBindingsFile
    )
  })

  it('JSON 损坏时回退出厂绑定', async () => {
    await writeAgentFile(C().paths.skillBindingsFile, null, ']]坏文件')
    await expect(effectiveSkillBindings(dir)).resolves.toEqual(FACTORY_BINDINGS.bindings)
  })
})

describe('effectiveDirectoryMapping', () => {
  it('工作空间文件存在且合法时以文件为真源；未知/非法 agentId 条目丢弃并留痕', async () => {
    await writeAgentFile(C().paths.directoryMappingFile, {
      novel: {
        '正文/': KNOWN_AGENT,
        '废弃目录/': '不存在的代理',
        '数字值/': 42,
      },
      screenplay: {},
    })
    await expect(effectiveDirectoryMapping(dir)).resolves.toEqual({
      novel: { '正文/': KNOWN_AGENT },
      screenplay: {},
    })
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('目录映射含无效代理 ID'), 'novel', '废弃目录/', '不存在的代理'
    )
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('目录映射含无效代理 ID'), 'novel', '数字值/', 42
    )
  })

  it('代理领域与映射段不一致的条目丢弃并留痕', async () => {
    const screenplayAgent = [...agentIds()].find(id => id.startsWith('screenplay-')) ?? 'screenplay-writer'
    await writeAgentFile(C().paths.directoryMappingFile, {
      novel: { '错配目录/': screenplayAgent },
      screenplay: {},
    })
    await expect(effectiveDirectoryMapping(dir)).resolves.toEqual({ novel: {}, screenplay: {} })
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('目录映射代理与作品领域不匹配'), 'novel', '错配目录/', screenplayAgent
    )
  })

  it('文件缺失时告警并回退出厂目录映射', async () => {
    await expect(effectiveDirectoryMapping(dir)).resolves.toEqual(FACTORY_MAPPING)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('目录映射缺失/损坏'), C().paths.directoryMappingFile
    )
  })

  it('JSON 损坏与顶层形状无效（数组/字符串）均回退出厂', async () => {
    await writeAgentFile(C().paths.directoryMappingFile, null, '{ 坏')
    await expect(effectiveDirectoryMapping(dir)).resolves.toEqual(FACTORY_MAPPING)
    await writeAgentFile(C().paths.directoryMappingFile, null, '[]')
    await expect(effectiveDirectoryMapping(dir)).resolves.toEqual(FACTORY_MAPPING)
    await writeAgentFile(C().paths.directoryMappingFile, null, '"字符串"')
    await expect(effectiveDirectoryMapping(dir)).resolves.toEqual(FACTORY_MAPPING)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('目录映射形状无效'), C().paths.directoryMappingFile
    )
  })
})

describe('persist*', () => {
  it('persistToolBindings 以与出厂同构的 { bindings } 形状全量落盘', async () => {
    const next = { [KNOWN_AGENT]: ['read', 'mcp__files__*'] }
    await persistToolBindings(dir, next)
    const file = join(dir, C().paths.agentDir, C().paths.toolBindingsFile)
    expect(JSON.parse(await readFile(file, 'utf-8'))).toEqual({ bindings: next })
  })

  it('persistSkillBindings 以与出厂同构的 { bindings, disabled } 形状落盘', async () => {
    const next = { [KNOWN_AGENT]: ['sk-1'] }
    await persistDisabledSkills(dir, ['off-skill'])
    await persistSkillBindings(dir, next)
    const file = join(dir, C().paths.agentDir, C().paths.skillBindingsFile)
    // 停用清单是用户的独立裁决：绑定的另一次保存不得连带清空
    expect(JSON.parse(await readFile(file, 'utf-8'))).toEqual({ bindings: next, disabled: ['off-skill'] })
  })

  it('effectiveDisabledSkills 读停用清单；缺键回退出厂空清单、非数组按出厂处理', async () => {
    await expect(effectiveDisabledSkills(dir)).resolves.toEqual([])
    await writeAgentFile(C().paths.skillBindingsFile, { bindings: {}, disabled: ['a', 1] })
    await expect(effectiveDisabledSkills(dir)).resolves.toEqual(['a'])
    await writeAgentFile(C().paths.skillBindingsFile, { bindings: {}, disabled: '不是数组' })
    await expect(effectiveDisabledSkills(dir)).resolves.toEqual([])
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('技能停用清单形状无效'), C().paths.skillBindingsFile
    )
  })
})
