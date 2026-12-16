// 流水线模板（工作空间 .inkmind/pipeline-templates.json 全量文件为真源）
//
// 形态与流水线定义同构（同一份 validatePipelineBlocks 校验，两处不再各写一套）：
// 空区块树是合法模板（空白骨架：作者自建全部区块），建书时只建书不建流水线。
// 缺失/损坏/任意条目非法一律先备份原档再恢复出厂捆绑，杜绝「把合法子集交给 save/delete 后再全量覆盖」。
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { PipelineBlock, PipelineTemplate } from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { writeJson, writeTextAtomically } from '../fs/json-ops.js'
import { createSerialQueue } from '../fs/serial-queue.js'
import { readBundledPipelineTemplates } from '../fs/builtin-defaults.js'
import { assertBlockAgentsRegistered, createPipeline, validatePipelineBlocks } from './definition-store.js'
import { safeIdPattern, requireString } from '../ipc/validation.js'
import { validateAuthoringConfig } from './authoring-config.js'
import { writeLog } from '../logger.js'
import { describeError, describeErrorDetail } from '../../shared/error-text.js'
import { withExclusiveFileLockAsync } from './start-lock.js'
interface TemplatesFile {
  templates?: unknown[]
}


/** 模板候选校验（allowEmpty：空白骨架模板的区块树合法为空）。 */
export function validatePipelineTemplate(raw: unknown): PipelineTemplate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('模板参数无效')
  const record = raw as Record<string, unknown>
  const id = requireString(record.id, '模板 ID 无效', C().validation.templateIdMaxLength)
  if (!safeIdPattern().test(id)) throw new Error('模板 ID 无效（仅允许字母、数字、下划线与连字符）')
  // 名称上限与流水线同源：「流水线反向保存为模板」时 101-200 字符的合法流水线名不得被拒
  const name = requireString(record.name, '模板名称无效', C().pipeline.nameMaxLength)
  if (typeof record.description === 'string' && record.description.includes('\0')) throw new Error('模板描述无效')
  const description = typeof record.description === 'string' ? record.description.slice(0, C().pipeline.descriptionMaxLength) : ''
  const blocks: PipelineBlock[] = validatePipelineBlocks(record.blocks, { allowEmpty: true })
  const authoring = validateAuthoringConfig(record.authoring, blocks)
  if (record.kind !== undefined && record.kind !== 'novel' && record.kind !== 'screenplay' && record.kind !== 'shared') {
    throw new Error('模板作品类型无效（只能是 novel、screenplay 或 shared）')
  }
  const kind = record.kind as 'novel' | 'screenplay' | 'shared' | undefined
  return { id, name, description, ...(kind ? { kind } : {}), blocks, ...(authoring ? { authoring } : {}) }
}

export function getTemplateFilePath(inkmindDir: string): string {
  return join(inkmindDir, C().paths.pipelineTemplatesFile)
}

/** 模板写串行化队列：save/delete/reset 均为读-改-写整文件（共享小件见 fs/serial-queue） */
const withWriteLock = createSerialQueue().run

async function writeTemplateSet(filePath: string, templates: readonly PipelineTemplate[], operation: string): Promise<void> {
  try {
    await writeJson(filePath, { templates })
  } catch (error) {
    writeLog('error', 'pipeline', `template_${operation}_write_failed path=${filePath} detail=${describeErrorDetail(error)}`)
    throw error
  }
}

interface ParsedTemplateList {
  templates: PipelineTemplate[]
  issues: string[]
}

/** 条目级解析只用于生成诊断；发现任意非法/重复条目即由 loadTemplates 备份原档并恢复出厂。 */
function parseTemplateList(raw: unknown, label: string): ParsedTemplateList {
  if (!Array.isArray(raw)) return { templates: [], issues: ['templates 字段不是数组'] }
  const templates: PipelineTemplate[] = []
  const issues: string[] = []
  const seen = new Set<string>()
  for (let index = 0; index < raw.length; index++) {
    try {
      const template = validatePipelineTemplate(raw[index])
      if (seen.has(template.id)) {
        issues.push(`重复模板 ID ${template.id}`)
        writeLog('warn', 'pipeline', `template_entry_rejected label=${label} index=${index} reason=duplicate id=${template.id}`)
        continue
      }
      seen.add(template.id)
      templates.push(template)
    } catch (error) {
      issues.push(`第 ${index + 1} 项无效：${describeError(error)}`)
      writeLog('warn', 'pipeline', `template_entry_rejected label=${label} index=${index} detail=${describeErrorDetail(error)}`)
    }
  }
  return { templates, issues }
}

/** 出厂清单逐条过校验：任一非法或重复条目都使整份清单失败，不能把合法子集当作出厂全集。 */
function validatePipelineTemplateList(raw: unknown, label = '出厂模板'): PipelineTemplate[] {
  const parsed = parseTemplateList(raw, label)
  if (parsed.issues.length > 0) throw new Error(`${label}存在无效条目：${parsed.issues.join('；')}`)
  return parsed.templates
}

/** 恢复、补齐与公开读取共用的出厂清单入口，禁止任何路径绕过逐条校验。 */
export async function readValidatedBundledPipelineTemplates(): Promise<PipelineTemplate[]> {
  return validatePipelineTemplateList(await readBundledPipelineTemplates(), '出厂模板')
}

/** 读取工作空间模板列表。缺失/整体损坏/任意条目损坏都先保存原始全文，再恢复出厂模板。 */
async function loadTemplates(inkmindDir: string): Promise<PipelineTemplate[]> {
  const filePath = getTemplateFilePath(inkmindDir)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('error', 'pipeline', `template_read_failed path=${filePath} detail=${describeErrorDetail(error)}`)
      throw error
    }
    writeLog('warn', 'pipeline', `template_file_missing path=${filePath}`)
    return restoreFactory(filePath, null)
  }
  let file: TemplatesFile
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('根结构不是对象')
    file = parsed as TemplatesFile
  } catch (error) {
    writeLog('warn', 'pipeline', `template_file_corrupt path=${filePath} detail=${describeErrorDetail(error)}`)
    return restoreFactory(filePath, raw)
  }
  const parsed = parseTemplateList(file.templates, 'templates')
  if (parsed.issues.length > 0) {
    writeLog('error', 'pipeline', `template_file_partial_corrupt path=${filePath} issues=${parsed.issues.join('；')}`)
    return restoreFactory(filePath, raw)
  }
  return parsed.templates
}

/** 损坏/缺失文件的出厂恢复。原档存在时备份成功是覆盖前提；备份或回写失败均向上抛出。 */
async function restoreFactory(filePath: string, raw: string | null): Promise<PipelineTemplate[]> {
  const factory = await readValidatedBundledPipelineTemplates()
  if (raw === null) {
    try {
      await writeFile(filePath, JSON.stringify({ templates: factory }, null, 2), { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      // 并发首读：另一实例/种子流程已创建该文件时，直接读取对方刚写入的版本，而不是把 EEXIST 当失败
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return await loadTemplates(dirname(filePath))
      writeLog('error', 'pipeline', `template_missing_restore_failed path=${filePath} detail=${describeErrorDetail(error)}`)
      throw error
    }
  } else {
    const backupPath = `${filePath}.bak`
    try {
      await writeTextAtomically(backupPath, raw)
    } catch (error) {
      writeLog('error', 'pipeline', `template_backup_failed path=${backupPath} detail=${describeErrorDetail(error)}`)
      throw new Error(`模板原档备份失败，已停止恢复：${backupPath}`)
    }
    // 备份完成后在跨进程内核锁内复核并回写：比较与发布之间不再留下外部写入窗口。
    const restored = await withExclusiveFileLockAsync(`${filePath}.guard`, async () => {
      const current = await readFile(filePath, 'utf8').catch((error: unknown) => {
        writeLog('error', 'pipeline', `template_restore_recheck_failed path=${filePath} detail=${describeErrorDetail(error)}`)
        throw error
      })
      if (current !== raw) {
        writeLog('warn', 'pipeline', `template_restore_rejected_concurrent path=${filePath}`)
        throw new Error('模板文件在恢复期间发生变化，已停止覆盖')
      }
      try {
        await writeJson(filePath, { templates: factory })
      } catch (error) {
        writeLog('error', 'pipeline', `template_factory_restore_failed path=${filePath} detail=${describeErrorDetail(error)}`)
        throw error
      }
    }, {
      attempts: C().limits.atomicWriteRenameRetries,
      retryDelayMs: C().limits.atomicWriteRetryBackoffMs,
    })
    if (!restored.acquired) throw new Error('模板文件恢复锁竞争，已停止覆盖')
    writeLog('warn', 'pipeline', `template_corrupt_backup_saved path=${backupPath}`)
  }
  writeLog('warn', 'pipeline', `template_factory_restored path=${filePath} count=${factory.length}`)
  return factory
}

/** 读取全部模板。读恢复与保存/删除共用写队列，杜绝恢复回写和用户保存交错。 */
export async function listAllTemplates(inkmindDir: string): Promise<PipelineTemplate[]> {
  return withWriteLock(() => loadTemplates(inkmindDir))
}

/**
 * 出厂模板与工作空间模板的差集（出厂有、工作空间没有的条目）。
 *
 * 出厂模板随应用升级新增时，既有工作空间的模板文件是种子时的旧副本，新模板不会自动出现；
 * 而「恢复出厂模板」是全量覆盖（会连用户自建模板一起没），不能当增量通道用。
 * 故增量交付走显式动作（面板「补齐出厂模板」），本函数只负责算差集供界面提示。
 * 工作空间已有的同 id 条目视为用户已持有（可能改过），既不算差集也不被覆盖。
 *
 * 出厂清单读不出来不致命：工作空间模板自身照常可用，差集只是空（界面不提示补齐）。
 */
export async function listFactoryTemplateGaps(inkmindDir: string, currentTemplates?: readonly PipelineTemplate[]): Promise<PipelineTemplate[]> {
  let factory: PipelineTemplate[] = []
  try {
    factory = await readValidatedBundledPipelineTemplates()
  } catch {
    factory = []
  }
  // 调用方刚读过模板清单时直接复用：本函数与 listAllTemplates 各读一次同一文件纯属重复 I/O
  const current = currentTemplates ?? await listAllTemplates(inkmindDir)
  const owned = new Set(current.map(item => item.id))
  return factory.filter(item => !owned.has(item.id))
}

/**
 * 出厂模板增量补齐：把工作空间没有的出厂模板追加进模板文件，已有条目一律不动
 * （用户自建模板、用户改过的出厂条目都原样保留）。返回本次补齐的模板清单。
 * 写队列与保存/删除共用：补齐与用户改模板交错时不会互相覆盖。
 */
export async function mergeFactoryTemplates(inkmindDir: string): Promise<PipelineTemplate[]> {
  return withWriteLock(async () => {
    const current = await loadTemplates(inkmindDir)
    const owned = new Set(current.map(item => item.id))
    const factory = await readValidatedBundledPipelineTemplates()
    const additions = factory.filter(item => !owned.has(item.id))
    if (additions.length === 0) return []
    await writeTemplateSet(getTemplateFilePath(inkmindDir), [...current, ...additions], 'merge-factory')
    writeLog('info', 'pipeline', `template_factory_merged added=${additions.map(item => item.id).join(',')}`)
    return additions
  })
}

/** 创建或更新模板（同 ID 原位替换，新 ID 追加到末尾）。 */
export async function saveTemplate(inkmindDir: string, template: unknown): Promise<PipelineTemplate> {
  const validated = validatePipelineTemplate(template)
  await assertBlockAgentsRegistered(inkmindDir, validated.blocks)
  return withWriteLock(async () => {
    const current = await loadTemplates(inkmindDir)
    const index = current.findIndex(item => item.id === validated.id)
    if (index >= 0) current[index] = validated
    else current.push(validated)
    await writeTemplateSet(getTemplateFilePath(inkmindDir), current, 'save')
    return validated
  })
}

/** 删除模板：从工作空间全量列表移除（至少保留一个）；成功销毁用户数据必留痕。 */
export async function deleteTemplate(inkmindDir: string, templateId: string): Promise<{ deleted: boolean }> {
  return withWriteLock(async () => {
    const current = await loadTemplates(inkmindDir)
    if (!current.some(item => item.id === templateId)) return { deleted: false }
    if (current.length <= 1) throw new Error('至少需要保留一个模板')
    const next = current.filter(item => item.id !== templateId)
    await writeTemplateSet(getTemplateFilePath(inkmindDir), next, 'delete')
    writeLog('info', 'pipeline', `template_deleted id=${templateId} remaining=${next.length}`)
    return { deleted: true }
  })
}

/** 恢复出厂模板：用户显式 destructive 操作，直接以捆绑内容全量重写。 */
export async function resetTemplatesToDefaults(inkmindDir: string): Promise<PipelineTemplate[]> {
  return withWriteLock(async () => {
    const factory = await readValidatedBundledPipelineTemplates()
    await writeTemplateSet(getTemplateFilePath(inkmindDir), factory, 'reset')
    writeLog('info', 'pipeline', `template_defaults_restored count=${factory.length}`)
    return factory
  })
}

/** 建书时按模板落一条同名流水线：模板的唯一作用是快速初始化区块树。
 *  落盘后与作者自建完全等价（可改可删可全删）。空区块树的模板（空白骨架）只建书不建流水线。 */
export async function createPipelineFromTemplate(
  cwd: string,
  inkmindDir: string,
  novelId: string,
  novelName: string,
  templateId: string,
): Promise<void> {
  const templates = await listAllTemplates(inkmindDir)
  const template = templates.find(item => item.id === templateId)
  if (!template) {
    writeLog('warn', 'pipeline', `template_missing_at_create novelId=${novelId} templateId=${templateId}`)
    return
  }
  if (template.blocks.length === 0) return
  // 模板适用类型必须与目标作品类型一致（专用模板不可套用到另一类型项目；shared 通用）
  const { detectProjectKind } = await import('../fs/project-kind.js')
  const projectKind = detectProjectKind(cwd)
  const templateKind = template.kind ?? 'shared'
  if (projectKind && templateKind !== 'shared' && templateKind !== projectKind) {
    writeLog('warn', 'pipeline', `template_kind_mismatch novelId=${novelId} templateId=${templateId} templateKind=${templateKind} projectKind=${projectKind}`)
    throw new Error(`模板「${template.name}」不适用于当前作品类型`)
  }
  await assertBlockAgentsRegistered(inkmindDir, template.blocks)
  await createPipeline(cwd, {
    novelId,
    name: novelName,
    description: template.description,
    blocks: template.blocks.map(block => structuredClone(block)),
    ...(template.authoring ? { authoring: structuredClone(template.authoring) } : {}),
  })
  writeLog('info', 'pipeline', `pipeline_created_from_template novelId=${novelId} templateId=${templateId} blocks=${template.blocks.length}`)
}