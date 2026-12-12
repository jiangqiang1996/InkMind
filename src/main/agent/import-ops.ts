// 导入搬运的工具层编排（内置全局助手与外部驱动模式共用）：
// 小说记录 → 计划路径归一 → 读计划/候选表 → placeImportPlan。
// 这里不处理导入授权（内置模式由 global-tools 的 intent 负责；外部模式不设来源授权），
// 也不处理 UI 文案，只返回结构化结果。
import { isAbsolute, join, relative, resolve } from 'node:path'
import { C } from '../../shared/app-config.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { getAppConfigPath, getWorkspaceRoot } from '../fs/workspace-init.js'
import { getNovelRecord } from '../fs/novel-ops.js'
import {
  importSourceDirAbs,
  placeImportPlan,
  readImportPlan,
  type ImportPlan,
  type PlaceInput,
  type PlaceOutcome,
} from './import-place.js'

interface PlaceImportFromDiskInput {
  novelId: string
  /** 计划路径：小说相对 posix 路径或小说目录内的绝对路径 */
  planPath: string
  agentId: string
  taskId: string
  signal?: AbortSignal
  /** 外部驱动模式传 false：搬运不写版本历史 */
  recordVersion?: boolean
}

interface PlaceImportFromDiskResult {
  planPath: string
  plan: ImportPlan
  outcome: PlaceOutcome
}

/** 读取候选表（startCandidate 解析用；缺失或损坏返回 null，计划改用显式行号即可） */
export async function readCandidateTable(path: string): Promise<PlaceInput['candidates']> {
  const { readFile } = await import('node:fs/promises')
  const raw = await readFile(path, 'utf-8').catch(() => null)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { files?: unknown }).files)) return null
    return parsed as PlaceInput['candidates']
  } catch {
    return null
  }
}

/** 计划路径归一为小说相对 posix；越界/非法返回 null */
export function normalizePlanPath(novelPath: string, planPath: string): string | null {
  if (typeof planPath !== 'string' || !planPath.trim() || planPath.includes('\0')) return null
  if (isAbsolute(planPath)) {
    const rel = relative(resolve(novelPath), resolve(planPath))
    if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) return null
    return rel.split(/[\\/]+/).join('/')
  }
  return isSafeRelativePath(planPath) ? planPath.replace(/\\/g, '/') : null
}

/** 按磁盘上的搬运计划执行搬运（计划/候选表读取、回读校验、书名回写、搬运校验台账） */
export async function placeImportFromDisk(input: PlaceImportFromDiskInput): Promise<PlaceImportFromDiskResult> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  const record = await getNovelRecord(root, input.novelId, getAppConfigPath())
  if (!record) throw new Error(`小说不存在: ${input.novelId}`)
  const planRel = normalizePlanPath(record.path, input.planPath)
  if (!planRel) throw new Error('planPath 必须是小说目录内的相对路径或绝对路径')
  const plan = await readImportPlan(record.path, planRel)
  if (!plan) throw new Error(`搬运计划不存在或格式非法: ${input.planPath}`)
  const candidates = await readCandidateTable(join(importSourceDirAbs(record.path), C().novelImport.candidateFile))
  const outcome = await placeImportPlan({
    novelPath: record.path,
    novelId: input.novelId,
    plan,
    candidates,
    agentId: input.agentId,
    taskId: input.taskId,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.recordVersion === false ? { recordVersion: false } : {}),
  })
  return { planPath: planRel, plan, outcome }
}
