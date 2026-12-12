// 代理配置夹具（工作空间 .inkmind/agent-presets.yml）：
// 工作空间真源架构下，应用启动已完成出厂种子，夹具写入 = 直接覆盖种子副本；全量文件不再与出厂合并，
// 夹具须携带会被消费的全部条目——最稳妥做法是以出厂为基底、仅覆盖目标条目（本助手的 factoryAgents 开关）。
// E2E Node 上下文不能 import src/main（electron 依赖），故这里只按文件格式直接读写：
// 用 yaml 包（apps/desktop 直依赖）解析/序列化，出厂内容直读仓库 defaults/agent-presets.yml。
// 文件结构（官方 dsh 组合条目，与 src/main/fs/agent-presets-format.ts 同口径）：
//   - { id: inkmind-system-prompt, name: '@deepseek-ai/dsh-system-prompt', config: { personaSuffix } }
//   - { id: inkmind-agent-<id>, name: '@deepseek-ai/dsh-agent-preset',
//       config: { id, plugins: [{ name: '@deepseek-ai/dsh-persona', config: { prefix, suffix, complete, includeRuntimeContext } }] } }
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

// helpers/ 位于 tests/e2e/helpers，仓库根向上三级（与 fixtures/factory-json.ts 同口径）
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export interface AgentPresetsFixtureOptions {
  /** 全局基础提示词（部署级 personaSuffix） */
  base: string
  /** true = 连同出厂的全部代理 persona 条目一并写入；缺省 = 只写基础条目（各代理无身份段） */
  factoryAgents?: boolean
}

/** 读出厂代理配置条目（defaults/agent-presets.yml 的原始条目数组） */
async function readFactoryRows(): Promise<Array<Record<string, unknown>>> {
  return YAML.parse(await readFile(join(repoRoot, 'defaults', 'agent-presets.yml'), 'utf-8')) as Array<Record<string, unknown>>
}

/** 写出工作空间 .inkmind/agent-presets.yml（覆盖既有种子副本） */
export async function writeAgentPresetsFixture(inkmindDir: string, options: AgentPresetsFixtureOptions): Promise<void> {
  const rows: Array<Record<string, unknown>> = [
    { id: 'inkmind-system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { personaSuffix: options.base } },
  ]
  if (options.factoryAgents) {
    for (const row of await readFactoryRows()) {
      if (row?.name === '@deepseek-ai/dsh-agent-preset') rows.push(row)
    }
  }
  await writeFile(join(inkmindDir, 'agent-presets.yml'), YAML.stringify(rows), 'utf-8')
}
