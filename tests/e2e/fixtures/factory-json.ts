// 工作空间全量夹具数据（工作空间真源架构）：
// 应用启动（initWorkspace → seedWorkspaceDefaults）已完成出厂种子，E2E 夹具写入 = 直接覆盖种子副本。
// 全量文件不再与出厂合并：夹具必须携带会被消费的全部条目，最稳妥做法是以仓库 defaults/ 为基底、仅覆盖目标条目。
// E2E Node 上下文不能 import src/main（electron 依赖）：出厂内容用 fs 直读仓库 defaults/，
// 路径相对本文件定位仓库根，不依赖 process.cwd()（与 e2e/helpers/electron-session.ts 的 projectRoot 同口径）。
// 位置约定：测试数据归 fixtures/（Playwright 技能目录约束），fixture 扩展与工具函数归 helpers/。
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// fixtures/ 位于 tests/e2e/fixtures，仓库根向上三级（与 helpers/ 同深度）
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** 出厂工具绑定表（agents/tool-bindings.json 全量形状）：
 *  工具可用性 = 绑定表 × 运行时注册表求交，文件可达范围另由会话 cwd 围栏与用户选择票据决定，
 *  故夹具不再有按代理的读写路径范围，只有逐代理的工具名清单。 */
export type FactoryToolBindings = { bindings: Record<string, string[]> }

/** 以出厂绑定表为基底、逐个覆盖目标代理的绑定清单（未覆盖的代理沿用出厂）。
 *  写工作空间副本用：夹具须携带会被消费的全部条目，只覆盖目标代理最省事也最贴近真实种子。 */
export async function factoryToolBindingsWith(
  overrides: Record<string, string[]>
): Promise<FactoryToolBindings> {
  const base = await readFactoryJson<FactoryToolBindings>('agents/tool-bindings.json')
  return { bindings: { ...base.bindings, ...overrides } }
}

/** 读仓库 defaults/ 出厂捆绑 JSON 文件（工具绑定表、技能绑定、流水线模板等，均为纯 JSON） */
export async function readFactoryJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(join(repoRoot, 'defaults', relativePath), 'utf-8')) as T
}

/** 出厂代理显示名表（constants.json agents.labels 段：代理 id → 中文标签）。
 *  显示名随需求演进（这一轮 写作代理 改称 正文创作代理、资料库研究代理 改称 创意研究代理、
 *  发版介绍代理 改称 发版与封面代理，且新增 大纲代理），用例一律取真源、不手抄副本，
 *  否则每次改名都让一批用例假红——与 readFactoryAgentSuggestions 同一纪律。 */
export type FactoryAgentLabels = Record<string, string>

let agentLabelsCache: Promise<FactoryAgentLabels> | null = null

/** 读出厂代理显示名表（进程内缓存一次）：E2E 断言「选项/选中项含某代理」都用它 */
export function readFactoryAgentLabels(): Promise<FactoryAgentLabels> {
  agentLabelsCache ??= readFactoryJson<{ agents: { labels: FactoryAgentLabels } }>('constants.json')
    .then(constants => constants.agents.labels)
  return agentLabelsCache
}

/** 出厂快捷建议表（constants.json defaultAgentSuggestions 段：代理 id → 建议条目） */
export type FactoryAgentSuggestions = Record<string, Array<{ id: string; text: string }>>

/** 读出厂快捷建议表：建议文案随需求演进，e2e 断言一律取真源、用例内不手抄副本（防文案改写即脱靶） */
export async function readFactoryAgentSuggestions(): Promise<FactoryAgentSuggestions> {
  const constants = await readFactoryJson<{ defaultAgentSuggestions: FactoryAgentSuggestions }>('constants.json')
  return constants.defaultAgentSuggestions
}
