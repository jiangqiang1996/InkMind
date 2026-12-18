// 工作空间基础确定性操作（内部能力清单与外部驱动模式共用）：
// 工作空间解析、小说记录读取、建书、列书。这里不依赖 dsh 运行时与任何模型。
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { NovelItem } from '../../shared/types/index.js'
import { getAppConfigPath, getWorkspaceRoot } from '../fs/workspace-init.js'
import { createNovel, getNovelRecord, listNovelRecords } from '../fs/novel-ops.js'
import { broadcastNovelsChanged } from '../mcp-server/broadcast.js'

interface WorkspaceContext {
  root: string
  agentDir: string
}

/** 工作空间根（未初始化即中文报错；调用方按工具失败处理） */
export async function requireWorkspace(): Promise<WorkspaceContext> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  return { root, agentDir: join(root, INKMIND_DIR) }
}

/** 小说 id → 记录与绝对目录（未命中即中文报错） */
export async function novelContext(novelId: string): Promise<{ novelId: string; cwd: string }> {
  const root = await requireWorkspace().then(context => context.root)
  const record = await getNovelRecord(root, novelId, getAppConfigPath())
  if (!record) throw new Error(`小说不存在：${novelId}`)
  return { novelId: record.id, cwd: record.path }
}

/** 内部模式的作品清单（id/name/author/path/kind） */
export async function listNovelSummaries(): Promise<Array<{
  id: string
  name: string
  author: string
  path: string
  kind: 'novel' | 'screenplay'
}>> {
  const { root } = await requireWorkspace()
  const novels = await listNovelRecords(root, getAppConfigPath())
  return novels.map(novel => ({
    id: novel.id,
    name: novel.name,
    author: novel.author ?? '',
    path: novel.path,
    kind: novelKindOf(novel),
  }))
}

export interface NovelOption {
  id: string
  name: string
  author: string
  path: string
  kind: 'novel' | 'screenplay'
  instructionsPath: string
  lastOpenedAt: string | null
  chapterCount: number
  importState?: NovelItem['importState']
}

function novelKindOf(novel: NovelItem): 'novel' | 'screenplay' {
  return novel.kind === 'screenplay' ? 'screenplay' : 'novel'
}

/** 外部模式的作品清单（附加项目 AGENTS.md 路径与最近打开时间；按最近打开倒序） */
export async function listNovelOptions(): Promise<NovelOption[]> {
  const { root } = await requireWorkspace()
  const novels = await listNovelRecords(root, getAppConfigPath())
  return novels
    .map(novel => ({
      id: novel.id,
      name: novel.name,
      author: novel.author ?? '',
      path: novel.path,
      kind: novelKindOf(novel),
      instructionsPath: join(novel.path, C().paths.workspaceInstructionsFile),
      lastOpenedAt: novel.lastOpenedAt,
      chapterCount: novel.chapterCount,
      ...(novel.importState ? { importState: novel.importState } : {}),
    }))
    .sort((left, right) => {
      const leftAt = left.lastOpenedAt ?? ''
      const rightAt = right.lastOpenedAt ?? ''
      if (leftAt !== rightAt) return rightAt.localeCompare(leftAt)
      return left.name.localeCompare(right.name, 'zh-Hans-CN')
    })
}

/** 建作品（生成标准目录 + 登记记录 + 列表广播；无模型参与）。
 *  kind 缺省 novel；sourceNovelId 为跨类型参考来源（createNovel 内只读源项目并复制到新项目资料库）。 */
export async function createNovelRecord(args: {
  name?: string
  author?: string
  kind?: 'novel' | 'screenplay'
  sourceNovelId?: string
}): Promise<NovelItem> {
  const { root } = await requireWorkspace()
  const novel = await createNovel(root, args, getAppConfigPath())
  // 建作品改变的是作品列表，不是配置面板：走列表广播
  broadcastNovelsChanged()
  return novel
}
