/**
 * agent-config 工具绑定表兜底层补充覆盖（-extra2）
 *
 * 覆盖既有 spec（agent-config / agent-config-extra）未触达的两条兜底缝：
 * - 严格出厂读取器（readBundledToolBindings）暴露结构损坏后的行为：工作空间副本缺失时
 *   错误上抛（捆绑损坏不被静默吞成空表 = fail-closed）；general 是合法的出厂条目，
 *   与其余内置代理同表维护（绑定表是工具能力的唯一真源，无豁免旁路）；
 * - 工作空间副本存在时以副本为真源，捆绑损坏不升级为整体失效（升级瞬间的读侧不变量）；
 *   绑定项形态不在读取层过滤（工具名形态裁决在 custom-agent 写侧与绑定表 × 注册表求交层，
 *   读取侧只做「数组形状」归一，指向未注册工具的条目交由求交时静默失效）。
 *
 * 捆绑 fixture 经 INKMIND_DEFAULTS_DIR 注入受控临时目录，用例直接改写捆绑文件驱动
 * （模块级缓存只缓存目录路径不缓存内容，afterAll 还原进程环境）。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { effectiveToolBindings } from '../../../src/main/fs/agent-config'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

// ── 出厂捆绑 fixture（INKMIND_DEFAULTS_DIR 注入；须在首次出厂读取前设置）────
const bundleDir = await mkdtemp(join(tmpdir(), 'inkmind-agent-config-tool-bundle-'))
process.env.INKMIND_DEFAULTS_DIR = bundleDir
await mkdir(join(bundleDir, C().paths.agentDir), { recursive: true })
await writeFile(join(bundleDir, 'constants.json'), '{}', 'utf-8')

/** 出厂工具绑定的合法基线（严格读取器：bindings 必须是对象、条目必须是字符串数组） */
const FACTORY_TOOL_BINDINGS = { bindings: { writer: ['read', 'write'] } }

function bundledToolBindingsPath(): string {
  return join(bundleDir, C().paths.agentDir, C().paths.toolBindingsFile)
}

async function writeBundledToolBindings(content: unknown, raw?: string): Promise<void> {
  await writeFile(bundledToolBindingsPath(), raw ?? JSON.stringify(content), 'utf-8')
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-agent-config-tool-x2-'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await writeBundledToolBindings(FACTORY_TOOL_BINDINGS)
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

/** 写入工作空间 <dir>/agents/tool-bindings.json */
async function writeToolBindingsFile(content: unknown, raw?: string): Promise<void> {
  await mkdir(join(dir, C().paths.agentDir), { recursive: true })
  await writeFile(join(dir, C().paths.agentDir, C().paths.toolBindingsFile), raw ?? JSON.stringify(content), 'utf-8')
}

describe('严格出厂读取器的兜底姿态', () => {
  it('捆绑工具绑定含 general 行：合法条目（通用代理与其余内置代理同表维护）', async () => {
    await writeBundledToolBindings({ bindings: { [C().agents.novelGeneralId]: ['read'] } })

    await expect(effectiveToolBindings(dir)).resolves.toEqual({ [C().agents.novelGeneralId]: ['read'] })
  })

  it('捆绑工具绑定结构损坏 + 工作空间副本缺失：错误上抛而非静默按空表放行', async () => {
    // 静默返回空表会让该代理零工具却无任何留痕线索（授权面无声消失），故损坏显式暴露
    await writeBundledToolBindings(null, '{oops')

    await expect(effectiveToolBindings(dir)).rejects.toThrow('内置默认值文件不是合法 JSON')
  })

  it('捆绑工具绑定 bindings 非对象 + 工作空间副本缺失：抛「bindings 必须是对象」', async () => {
    await writeBundledToolBindings({ bindings: [1, 2] })

    await expect(effectiveToolBindings(dir)).rejects.toThrow('bindings 必须是对象')
  })

  it('工作空间副本的 general 行原样保留（删它等于把通用代理削成零工具）', async () => {
    await writeToolBindingsFile({ bindings: { [C().agents.novelGeneralId]: ['read', 'write'] } })

    await expect(effectiveToolBindings(dir)).resolves.toEqual({ [C().agents.novelGeneralId]: ['read', 'write'] })
  })

  it('工作空间副本存在时以副本为真源：捆绑损坏不升级为整体失效', async () => {
    await writeToolBindingsFile({ bindings: { writer: ['count_words'] } })
    await writeBundledToolBindings(null, '{oops')

    await expect(effectiveToolBindings(dir)).resolves.toEqual({ writer: ['count_words'] })
  })
})

describe('读取层的归一边界', () => {
  it('绑定项形态不在读取层过滤：非工具名的条目原样透出（裁决在绑定表 × 注册表求交层）', async () => {
    // 绑定表是授权面、注册表是存在面：读取侧不猜哪些条目有效，只保证数组形状，
    // 指向未注册工具的条目在求交时静默失效，避免「配置里配了但模型看不到」的反向错觉
    await writeToolBindingsFile({ bindings: { writer: ['read', '不是工具名', 'mcp__files__*'] } })

    await expect(effectiveToolBindings(dir)).resolves.toEqual({
      writer: ['read', '不是工具名', 'mcp__files__*'],
    })
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('非数组条目丢弃但同行合法条目保留，空数组条目按「显式清空授权」原样保留', async () => {
    await writeToolBindingsFile({ bindings: { writer: ['read'], 坏条目: 'read', 清空行: [] } })

    await expect(effectiveToolBindings(dir)).resolves.toEqual({ writer: ['read'], 清空行: [] })
  })
})
