// 工作空间级工具集：save_draft / create_novel / import_novel / update_app_settings /
// update_mcp_config / manage_skills / list_novels；delegate_task 属多代理编排组（两个作用域
// 都可绑定，registerGlobalAssistantTools 同点位注册）。
//
// 可用性口径：与其它工具完全一致——按代理的工具绑定清单决定可见与可执行，不再有
// 「只在全局会话可用 / 只有内置 global 身份可用」的硬编码隔离。绑定与作用域共同决定
// 实际效果：全局组工具只出现在列表页会话（小说域装配期按会话域剔除），
// 委派工具在两个作用域都可用（小说域委派当前书、列表域委派任意书）。
//
// 变更类工具（建书/设置/MCP/技能）只创建确认卡（global-action-store），用户确认后才执行；
// 导入工具族（import_novel / import_place / import_finish）为直调，全链在调用会话内跑完。
// 源路径安全姿态（与 global-mount-registry 模块头同口径）：技能安装目录只认本会话已挂载的
// 外部绝对路径（isMountedDir 判定）；import_novel 只认宿主 UI 以导入 intent 登记的来源路径，
// 模型传入的绝对路径逐项规范化匹配，普通上下文挂载与无 intent 请求均不具备导入授权。
import { existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { C } from '../../shared/app-config.js'
import { isLoaderProtectedConfigPath, overrideValueMismatch } from '../app-config.js'
import type { AgentId } from '../../shared/types/agent.js'
import type { PipelineBlock } from '../../shared/types/pipeline.js'
export { summarizePipelineRun } from '../workspace-tools/pipeline-summary.js'
import type {
  CreateNovelActionParams,
  ManageSkillsActionParams,
  ManageSkillsCreateFile,
  UpdateMcpActionParams,
  UpdateSettingsActionParams,
  UpdateToolBindingsActionParams,
  CreatePipelineActionParams,
  RunPipelineActionParams,
} from '../../shared/types/global-assistant.js'
import { getAgentIdentity, type AgentIdentity } from './dsh-tools.js'
import { saveGlobalAction } from './global-action-store.js'
import { isMountedDir, resolveImportIntent, commitImportIntent, draftsRootDir } from './global-mount-registry.js'
import { isSafePathSegment, isSafeRelativePath } from '../../shared/rel-path.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { isTextFileName } from '../../shared/text-files.js'
import { INKMIND_DIR, CONSTANTS_FILE } from '../../shared/protocol.js'
import { getWorkspaceRoot, getAppConfigPath } from '../fs/workspace-init.js'
import { deleteNovel, getNovelRecord } from '../fs/novel-ops.js'
import { loadAgentToolBindings } from './tool-binding.js'
import { normalizeAgentToolBindings } from '../fs/tool-binding-edit.js'
import { resolveAgentLabel } from '../fs/agent-labels.js'
import { assertBlockAgentsRegistered, getPipeline, validatePipelineBlocks } from '../pipeline/definition-store.js'
import { validateAuthoringConfig } from '../pipeline/authoring-config.js'
import { writeLog } from '../logger.js'
import { isKebabSkillId, normalizeSkillPackageFiles } from '../skills/skills-manager.js'
import { abandonStagedImport, assertActiveImport, stageImport, finishImport } from './import-staging.js'
import { placeImportFromDisk } from './import-ops.js'
import { capabilityOf, capabilityResultText, createGlobalCapabilityTools } from './global-capability-tools.js'
import { agentMatchesKind, type WorkKind } from '../../shared/work-kind.js'
import type { NovelItem } from '../../shared/types/index.js'

import { describeError } from '../../shared/error-text.js'
// 模型可见错误协议与 dsh-tools 同一实现（errorText/result 单源；code 校验交给 AgentErrorCode 联合类型）
import { errorText, result } from './dsh-tools.js'

/** 工具执行前的身份守卫：未注册身份的调用一律拒绝（防匿名调用）。 */
function requireIdentity(exec: { agent?: unknown }): AgentIdentity | undefined {
  return getAgentIdentity(exec.agent as never)
}

function requireStringParam(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }
  return value.trim()
}

/** 非法路径段判定：统一复用 shared/rel-path.isSafePathSegment（分隔符/盘符/控制字符/
 *  遍历段/尾随点空格/Windows 保留设备名），save_draft 与 create_novel 共用同一口径 */
function invalidPathSegment(value: string): boolean {
  return !isSafePathSegment(value)
}

/** 可选字符串参数（create_novel name/author 契约）：undefined/null/空白串一律按留空处理
 *  （description 宣称「可留空」，空白串报「参数无效」会诱发模型重试循环）；
 *  其余非字符串返回 null，由调用方报参数无效 */
function optionalStringParam(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** skillIds 参数解析（create_novel.initialTask / manage_skills.bind / delegate_task 三处共用）：：
 *  数组且逐元素为非空白字符串才返回 trim 后清单；元素形态不符即整体拒绝——静默过滤会把
 *  [123] 转译成空数组（manage_skills 的空数组 = 全量解绑，破坏性语义转译）。
 *  返回 not-array / bad-item 原因码，由调用方按自身面向模型的文案映射。 */
function parseSkillIdsParam(value: unknown): { items: string[] } | { error: 'not-array' | 'bad-item' } {
  if (!Array.isArray(value)) return { error: 'not-array' }
  const items: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return { error: 'bad-item' }
    items.push(item.trim())
  }
  return { items }
}

/** create.files 参数解析（多文件技能包）：路径词法、保留文件、大小写重复与体量闸门都在建卡前
 *  过一遍——坏参数不浪费一张确认卡，也不会等到用户确认后才报错。 */
function parseSkillFilesParam(value: unknown): { files: ManageSkillsCreateFile[] } | { error: string } {
  if (value === undefined || value === null) return { files: [] }
  if (!Array.isArray(value)) return { error: 'files 必须是 {path, content} 数组' }
  const entries: ManageSkillsCreateFile[] = []
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `files[${index}] 必须是 {path, content} 对象` }
    }
    const record = item as Record<string, unknown>
    if (typeof record.path !== 'string' || typeof record.content !== 'string') {
      return { error: `files[${index}] 的 path 与 content 都必须是字符串` }
    }
    entries.push({ path: record.path, content: record.content })
  }
  try {
    // 路径词法、保留名、大小写重复、单文件与合计体量：与真正落盘共用同一份校验，
    // 坏参数在确认卡创建前就拒绝（不浪费用户一次确认）
    return { files: normalizeSkillPackageFiles(entries) }
  } catch (error) {
    return { error: describeError(error) }
  }
}

/** 预览行截断（确认卡展示；actionPreviewMaxChars 单一来源） */
function capPreview(text: string): string {
  const max = C().globalAssistant.actionPreviewMaxChars
  return text.length > max ? `${text.slice(0, max)}…` : text
}

// ---------------------------------------------------------------------------
// save_draft：灵感草稿直调写入草稿区（落点在应用私有目录，无用户资产风险）
// ---------------------------------------------------------------------------

export function createSaveDraftTool() {
  return defineTool({
    name: 'save_draft',
    description: '把脑暴产出的新书素材（世界观/角色/大纲种子，md 或 txt 文本）保存为灵感草稿，供 create_novel 建书时复制进新书对应目录。draftName 为草稿组名（一次建书构想一个组）；fileName 为草稿内文件名（如 世界观.md、主角.md）；content 为完整文本内容。可多次调用往同一草稿组追加文件。',
    parameters: {
      draftName: { type: 'string', required: true, description: '草稿组名（建议用构想中的书名或主题）' },
      fileName: { type: 'string', required: true, description: '文件名（含 .md/.txt 扩展名）' },
      content: { type: 'string', required: true, description: '完整文本内容' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { draftName?: unknown; fileName?: unknown; content?: unknown }
        const draftName = requireStringParam(raw.draftName)
        const fileName = requireStringParam(raw.fileName)
        if (!draftName) return errorText('EAGENT_MODEL', '缺少 draftName 参数')
        if (!fileName) return errorText('EAGENT_MODEL', '缺少 fileName 参数')
        if (typeof raw.content !== 'string' || !raw.content.trim()) return errorText('EAGENT_MODEL', 'content 不能为空')
        // 路径注入防线：组名/文件名拒绝分隔符、盘符、遍历段（落盘路径域，与 novel-ops validateNovelId 同威胁模型）
        for (const [label, value] of [['draftName', draftName], ['fileName', fileName]] as const) {
          if (invalidPathSegment(value)) {
            return errorText('EAGENT_PATH', `${label} 含非法字符: ${value}`)
          }
        }
        if (!isTextFileName(fileName)) return errorText('EAGENT_PATH', `草稿文件仅支持文本扩展名: ${fileName}`)
        const target = join(draftsRootDir(identity.agentDir), draftName, fileName)
        await mkdir(join(target, '..'), { recursive: true })
        await writeFile(target, raw.content, 'utf-8')
        writeLog('info', 'main', `[global-tools] 草稿已保存: ${target} (${raw.content.length} 字符)`)
        return result(JSON.stringify({ ok: true, draftName, fileName, chars: raw.content.length }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `草稿保存失败: ${describeError(err)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// create_novel / create_screenplay：建项目确认卡（执行 = createNovel + 来源参考复制 + 草稿复制 + 广播）
// ---------------------------------------------------------------------------

interface CreateProjectCardOptions {
  /** 工具默认创建的项目类型；工具参数显式传 kind 时可覆盖（合法值 novel / screenplay） */
  defaultKind: WorkKind
  /** 工具自身的固定类型（create_screenplay 恒为 screenplay，不允许参数改回 novel） */
  lockedKind?: WorkKind
  toolName: 'create_novel' | 'create_screenplay'
}

/** 来源作品读取与类型校验：仅允许跨类型（小说↔剧本）作为参考来源；源作品只读，由 createNovel 复制到新项目资料库 */
async function resolveProjectSource(sourceNovelId: string, targetKind: WorkKind): Promise<
  | { ok: true; source: NovelItem; sourceKind: WorkKind }
  | { ok: false; code: string; message: string }
> {
  const root = await getWorkspaceRoot()
  if (!root) return { ok: false, code: 'EAGENT_SESSION', message: C().uiMessages.workspaceNotReady }
  let source: NovelItem | null
  try {
    source = await getNovelRecord(root, sourceNovelId, getAppConfigPath())
  } catch (err) {
    return { ok: false, code: 'EAGENT_MODEL', message: `来源作品无效: ${describeError(err)}` }
  }
  if (!source) return { ok: false, code: 'EAGENT_MODEL', message: `来源作品不存在：${sourceNovelId}` }
  const sourceKind: WorkKind = source.kind === 'screenplay' ? 'screenplay' : 'novel'
  if (sourceKind === targetKind) {
    return {
      ok: false,
      code: 'EAGENT_MODEL',
      message: `来源作品《${source.name}》与新建作品类型相同；转换参考仅在小说与剧本之间建立`,
    }
  }
  return { ok: true, source, sourceKind }
}

function createProjectCardTool(options: CreateProjectCardOptions) {
  const { defaultKind, lockedKind, toolName } = options
  const isScreenplayTool = lockedKind === 'screenplay'
  return defineTool({
    name: toolName,
    description: isScreenplayTool
      ? '创建新剧本项目（短剧/剧集/电影/舞台剧；生成确认卡，用户确认后在全局助手内直做到完成：建剧本项目+后置任务，不开窗，完成后告知项目名、用户在剧本列表手动进入）。'
        + 'name 为剧本名（可留空，进入工作台后再命名；允许重名，底层目录 ID 由系统随机生成）；author 为作者名（可留空，使用全局默认作者名）；'
        + 'sourceNovelId 可选，为已有【小说项目】ID（把该小说转换为剧本 / 基于已有小说创作剧本时填）：系统会新建剧本项目并把来源小说的设计、大纲、正文等必要产物复制到新项目的 资料库/来源小说/ 作为只读参考，绝不修改原小说；'
        + 'templateId 可选，为出厂流水线模板 ID（唯一作用是快速初始化流水线的区块树，作者随时可改删）；'
        + 'drafts 为此前 save_draft 保存的草稿 → 新剧本项目内相对路径映射（如 设计/剧本设定/00-剧本设定.md、集纲/0001-第1集.md），无草稿传空数组；'
        + 'initialTask 可选（用户要求建项目后接着写东西时填：agentId 为剧本域代理 ID 如 screenwriter、general，task 为具体写作要求，skillIds 为预载技能 ID，确认后直做到完成）。'
      : '创建新作品项目（默认小说项目；也可传 kind=screenplay 创建剧本项目，或直接用 create_screenplay 创建剧本）。'
        + '生成确认卡，用户确认后在全局助手内直做到完成：建项目+后置任务，不开窗，完成后告知作品名、用户在对应列表手动进入。'
        + 'name 为书名（默认网文风格：短而有冲击力、直给类型关键词与核心卖点；用户明确要求文艺/实体出版风格时用简短实体书名；可留空，进入工作台后再命名；允许重名，底层目录 ID 由系统随机生成）；'
        + 'author 为作者名（可留空，使用全局默认作者名）；kind 可选取 novel / screenplay（缺省 novel； screenplay 等同新建剧本项目）；'
        + 'sourceNovelId 可选，为已有【另一类型项目】ID（如基于已有剧本创建小说时填剧本项目 ID）：系统会新建作品并把来源的设定、大纲、剧本正文等必要产物复制到新项目的 资料库/来源剧本/ 或 资料库/来源小说/ 作为只读参考，绝不修改源作品；'
        + 'templateId 可选，为出厂流水线模板 ID（唯一作用是快速初始化流水线的区块树）；'
        + 'drafts 为此前 save_draft 保存的草稿 → 新项目内相对路径映射（targetPath 如 设计/世界观/核心设定.md、总纲/00-总纲.md），无草稿传空数组；'
        + 'initialTask 可选（用户要求建项目后接着写东西时填：agentId 为对应作品域的代理 ID，task 为具体写作要求，skillIds 为预载技能 ID，确认后直做到完成）。',
    parameters: {
      name: { type: 'string', description: isScreenplayTool ? '剧本名（可留空，稍后在工作台命名）' : '书名（默认网文风格、吸引点击；可留空，稍后在工作台命名）' },
      author: { type: 'string', description: '作者名（可留空，使用全局默认作者名）' },
      ...(isScreenplayTool ? {} : {
        kind: { type: 'string', enum: ['novel', 'screenplay'], description: '项目类型（缺省 novel；screenplay 创建剧本项目）' },
      }),
      sourceNovelId: {
        type: 'string',
        description: isScreenplayTool
          ? '来源小说项目 ID（可选；把已有小说转为剧本/基于小说改编时填：新建剧本并把来源复制到 资料库/来源小说/，不修改原小说）'
          : '来源作品 ID（可选；跨类型参考时填：新建小说可基于已有剧本，或新建剧本可基于已有小说；来源只读并复制到 资料库/来源剧本/ 或 资料库/来源小说/）',
      },
      templateId: { type: 'string', description: '出厂流水线模板 ID（可选；唯一作用是快速初始化流水线的区块树，可留空表示空白骨架）' },
      drafts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            draftName: { type: 'string', required: true, description: '草稿名（save_draft 时的 draftName）' },
            fileName: { type: 'string', required: true, description: '草稿内文件名' },
            targetPath: { type: 'string', required: true, description: '新项目内相对路径，如 设计/世界观/核心设定.md' },
          },
          additionalProperties: false,
        },
        description: '草稿映射 [{ draftName, fileName, targetPath }]；targetPath 为新项目内相对路径',
      },
      initialTask: {
        type: 'object',
        properties: {
          agentId: {
            type: 'string',
            required: true,
            description: isScreenplayTool
              ? '剧本域代理 ID（如 screenwriter、general、research）'
              : '对应作品域的代理 ID（小说域如 general、writer、worldview、outline；剧本项目如 screenwriter）',
          },
          task: { type: 'string', required: true, description: '建项目后直做的具体要求（如撰写总纲/前三章/分集大纲）' },
          skillIds: { type: 'array', items: { type: 'string' }, description: '预载技能 ID（可选）' },
        },
        additionalProperties: false,
        description: '建项目后直做的后置任务（可选；缺省只建空项目）',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as {
          name?: unknown; author?: unknown; kind?: unknown; sourceNovelId?: unknown
          templateId?: unknown; drafts?: unknown; initialTask?: unknown
        }
        // name 可选（书号解耦）：缺省/空白落占位名，进入工作台后可改
        const name = optionalStringParam(raw.name)
        if (name === null) return errorText('EAGENT_MODEL', 'name 参数必须是字符串')
        const author = optionalStringParam(raw.author)
        if (author === null) return errorText('EAGENT_MODEL', 'author 参数必须是字符串')
        const templateId = optionalStringParam(raw.templateId)
        if (templateId === null) return errorText('EAGENT_MODEL', 'templateId 参数必须是字符串')
        // 项目类型：固定类型工具不可改写；create_novel 允许 kind=screenplay 走剧本建卡
        let kind: WorkKind = lockedKind ?? defaultKind
        if (!lockedKind && raw.kind !== undefined && raw.kind !== null) {
          const requested = requireStringParam(raw.kind)
          if (requested !== 'novel' && requested !== 'screenplay') {
            return errorText('EAGENT_MODEL', 'kind 只能是 novel 或 screenplay')
          }
          kind = requested
        }
        const sourceNovelId = optionalStringParam(raw.sourceNovelId)
        if (sourceNovelId === null) return errorText('EAGENT_MODEL', 'sourceNovelId 参数必须是字符串')
        let sourceInfo: { source: NovelItem; sourceKind: WorkKind } | undefined
        if (sourceNovelId) {
          const resolved = await resolveProjectSource(sourceNovelId, kind)
          if (!resolved.ok) return errorText(resolved.code as never, resolved.message)
          sourceInfo = { source: resolved.source, sourceKind: resolved.sourceKind }
        }
        const draftsRaw = Array.isArray(raw.drafts) ? raw.drafts : []
        const drafts: CreateNovelActionParams['drafts'] = []
        const draftsRoot = draftsRootDir(identity.agentDir)
        for (const item of draftsRaw) {
          if (!item || typeof item !== 'object') return errorText('EAGENT_MODEL', 'drafts 条目必须是对象')
          const entry = item as { draftName?: unknown; fileName?: unknown; targetPath?: unknown }
          const draftName = requireStringParam(entry.draftName)
          const fileName = requireStringParam(entry.fileName)
          const targetPath = requireStringParam(entry.targetPath)
          if (!draftName || !fileName || !targetPath) return errorText('EAGENT_MODEL', 'drafts 条目缺 draftName/fileName/targetPath')
          // 路径注入防线（与 save_draft 同口径）：draftName/fileName 拒绝分隔符、
          // 盘符、遍历段——否则 existsSync(join(draftsRoot, draftName, fileName)) 可探测草稿区外文件，
          // copyDraftsIntoNovel 执行时 targetPath 也可写出新项目目录之外。
          for (const [label, value] of [['draftName', draftName], ['fileName', fileName]] as const) {
            if (invalidPathSegment(value)) {
              return errorText('EAGENT_PATH', `drafts 条目 ${label} 含非法字符: ${value}`)
            }
          }
          if (!isSafeRelativePath(targetPath)) return errorText('EAGENT_PATH', `drafts 条目 targetPath 含非法字符: ${targetPath}`)
          // 配置目录黑名单（与写车道 enforceWritePermission 同口径）：草稿不得映射进 .inkmind/
          // 覆盖层（constants.json、agents/tool-bindings.json、skills/<id>/SKILL.md 等）
          if (targetPath.split(/[\\/]/).some(isInkmindPathSegment)) {
            return errorText('EAGENT_PATH', `drafts 条目 targetPath 不能指向 ${INKMIND_DIR} 配置目录: ${targetPath}`)
          }
          if (!existsSync(join(draftsRoot, draftName, fileName))) {
            return errorText('EAGENT_PATH', `草稿不存在，请先用 save_draft 保存: ${draftName}/${fileName}`)
          }
          drafts.push({ draftName, fileName, targetPath })
        }
        // 后置任务可选：形态与代理类型适用面在建卡入口校验（作用域/注册由执行器复核，失败如实回卡）
        let initialTask: NonNullable<CreateNovelActionParams['initialTask']> | undefined
        if (raw.initialTask !== undefined) {
          if (!raw.initialTask || typeof raw.initialTask !== 'object') return errorText('EAGENT_MODEL', 'initialTask 必须是对象')
          const taskRaw = raw.initialTask as { agentId?: unknown; task?: unknown; skillIds?: unknown }
          const taskAgentId = requireStringParam(taskRaw.agentId)
          if (!taskAgentId) return errorText('EAGENT_MODEL', 'initialTask 缺 agentId 参数')
          if (typeof taskRaw.task !== 'string' || !taskRaw.task.trim()) return errorText('EAGENT_MODEL', 'initialTask.task 不能为空')
          if (taskRaw.task.length > C().validation.chatTextMaxLength) return errorText('EAGENT_MODEL', 'initialTask.task 超出长度上限')
          if (!agentMatchesKind(taskAgentId, kind)) {
            return errorText('EAGENT_MODEL', `代理「${taskAgentId}」不适用于${kind === 'screenplay' ? '剧本' : '小说'}项目；请改选${kind === 'screenplay' ? 'screenwriter / general' : '小说域代理（如 general / writer / outline）'}`)
          }
          const taskSkillIds: string[] = []
          if (taskRaw.skillIds !== undefined) {
            const parsedIds = parseSkillIdsParam(taskRaw.skillIds)
            if ('error' in parsedIds) {
              return errorText('EAGENT_MODEL', parsedIds.error === 'not-array'
                ? 'initialTask.skillIds 必须是字符串数组'
                : 'initialTask.skillIds 含非字符串或空白条目')
            }
            taskSkillIds.push(...parsedIds.items)
          }
          initialTask = { agentId: taskAgentId, task: taskRaw.task, ...(taskSkillIds.length > 0 ? { skillIds: taskSkillIds } : {}) }
        }
        const params: CreateNovelActionParams = {
          ...(name ? { name } : {}),
          ...(author ? { author } : {}),
          ...(kind === 'screenplay' ? { kind: 'screenplay' as const } : {}),
          ...(sourceNovelId ? { sourceNovelId } : {}),
          ...(templateId ? { templateId } : {}),
          drafts,
          ...(initialTask ? { initialTask } : {}),
        }
        const isScreenplay = kind === 'screenplay'
        const sourceRefLine = sourceInfo
          ? `来源参考：${sourceInfo.sourceKind === 'novel' ? '小说' : '剧本'}《${sourceInfo.source.name}》（复制到 资料库/${sourceInfo.sourceKind === 'novel' ? '来源小说' : '来源剧本'}/，源作品只读）`
          : null
        const card = saveGlobalAction({
          kind: isScreenplay ? 'createScreenplay' : 'createNovel',
          params,
          preview: [
            ...(isScreenplay ? ['类型：剧本'] : []),
            `${isScreenplay ? '剧本名' : '书名'}：${name ?? C().app.untitledNovelName}`,
            ...(author ? [`作者名：${author}`] : []),
            ...(sourceRefLine ? [sourceRefLine] : []),
            drafts.length === 0 ? `草稿：无（创建空${isScreenplay ? '剧本' : '书'}）` : `草稿复制：${drafts.length} 个文件`,
            ...drafts.map(d => `  ${d.draftName}/${d.fileName} → ${d.targetPath}`),
            ...(initialTask ? [`后置任务（${initialTask.agentId}）：${capPreview(initialTask.task)}`] : []),
          ],
        })
        return result(JSON.stringify({ ok: true, actionId: card.id, label: card.label, message: '确认卡已创建，等待用户确认后执行' }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `${isScreenplayTool ? '创建剧本' : '创建小说'}确认卡失败: ${describeError(err)}`)
      }
    },
  })
}

export function createCreateNovelTool() {
  return createProjectCardTool({ defaultKind: 'novel', toolName: 'create_novel' })
}

export function createCreateScreenplayTool() {
  return createProjectCardTool({ defaultKind: 'screenplay', lockedKind: 'screenplay', toolName: 'create_screenplay' })
}

// ---------------------------------------------------------------------------
// update_app_settings：设置覆盖层 patch 确认卡
// ---------------------------------------------------------------------------

/** 读取 patch 键的当前生效值（C() 合并快照）：点路径逐段下钻（Object.hasOwn，不走原型链——
 *  constructor/toString 等继承键不得被当作「已存在的配置键」放行）。数组元素键显式失败：
 *  deepSetPatch 的中间段遇数组即抛「键路径冲突」，mergeOverride 的数组整体替换语义也不支持
 *  按下标写入，两处都不接受 `xxx.<索引>` 形态。 */
function readCurrentConfigValue(dottedKey: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  let current: unknown = C()
  for (const segment of dottedKey.split('.')) {
    if (Array.isArray(current)) return { ok: false, reason: `键路径穿过数组元素，不支持按下标修改: ${dottedKey}` }
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
      return { ok: false, reason: `键不存在: ${dottedKey}（请核对配置键拼写；不支持新增键）` }
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return { ok: true, value: current }
}

/** 递归巡检 patch 对象值内的所有嵌套键：危险原型键与装载期安全锚点在建卡/执行两侧同口径拒绝 */
export function inspectPatchValuePaths(value: unknown, basePath: string): { kind: 'danger' | 'protected'; key: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
    const path = `${basePath}.${childKey}`
    if (childKey === '__proto__' || childKey === 'constructor' || childKey === 'prototype') return { kind: 'danger', key: path }
    if (isLoaderProtectedConfigPath(path)) return { kind: 'protected', key: path }
    const nested = inspectPatchValuePaths(child, path)
    if (nested) return nested
  }
  return null
}

/** 设置新值的形态预检（与 app-config.overrideValueMismatch 共用同一实现；strictUnknownKeys
 *  把落盘侧「未知键静默忽略」提前为拒绝）。类型/形状不符的 patch 能通过确认卡，却会在落盘时
 *  被 fail-closed 拒绝（仅 writeLog warn、保留内置值），而执行器仍无条件回执「设置已更新」——
 *  模型与用户误信已生效。此处把可修正的反馈提前到用户确认之前；落盘侧的 fail-closed 仍是最终
 *  权威（同向、不放松）。 */
function settingsValueMismatch(base: unknown, value: unknown, path: string): string | null {
  return overrideValueMismatch(base, value, path, { strictUnknownKeys: true })
}

export function createUpdateAppSettingsTool() {
  return defineTool({
    name: 'update_app_settings',
    // 受保护键清单与配置目录名真源动态拼接（protectedConfigKeys/INKMIND_DIR）：常量增删即同步，不留内联副本
    description: `修改应用全局设置（生成确认卡，用户确认后写入工作空间 ${INKMIND_DIR}/${CONSTANTS_FILE} 覆盖层并热重载）。patch 为「点路径 → 新值」映射，如 { "theme.darkBackground": "#101014", "editor.editorFontSizeDefault": 20 }。禁止触碰应用自举与安全边界键（${C().globalAssistant.protectedConfigKeys.join('/')}）。先用对话向用户复述将改动的键与值。`,
    parameters: {
      patch: { type: 'object', required: true, additionalProperties: true, description: '点路径 → 新值' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { patch?: unknown }
        if (!raw.patch || typeof raw.patch !== 'object' || Array.isArray(raw.patch)) return errorText('EAGENT_MODEL', 'patch 必须是 JSON 对象')
        const entries = Object.entries(raw.patch as Record<string, unknown>)
        if (entries.length === 0) return errorText('EAGENT_MODEL', 'patch 不能为空')
        const protectedKeys = new Set(C().globalAssistant.protectedConfigKeys)
        const preview: string[] = []
        const normalizedEntries: Array<[string, unknown]> = []
        for (const [rawKey, value] of entries) {
          // 键规范化先行（此前校验顺序反常：先比对受保护键再 trim，" theme.x" 可绕过比对写入死键）
          const key = rawKey.trim()
          const segments = key.split('.')
          if (!key || segments.some(segment => !segment)) return errorText('EAGENT_MODEL', `键路径无效: ${rawKey}`)
          // 原型污染防御：逐段拒绝危险键（与 ipc 侧 deepSetPatch 同口径）——patch 键最终拼入覆盖层写入，
          // 不得携带 Object.prototype 写入面
          if (segments.some(segment => segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
            return errorText('EAGENT_PERM', `键 ${key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
          }
          const top = segments[0]
          if (protectedKeys.has(top)) return errorText('EAGENT_PERM', `键 ${key} 属受保护配置（${top}），拒绝修改`)
          // 装载期安全锚点复核（与 app-config 的 mergeOverride 同一份清单）：protectedConfigKeys
          // 只列顶级段，覆盖不到 agents.webToolNames 这类嵌套锚点——漏查会让卡片建得出、
          // 落盘被静默回退、而执行器仍回执「设置已更新」，模型与用户双双误信已生效。
          if (isLoaderProtectedConfigPath(key)) return errorText('EAGENT_PERM', `键 ${key} 属装载期安全锚点，拒绝修改`)
          const nestedIssue = inspectPatchValuePaths(value, key)
          if (nestedIssue?.kind === 'danger') return errorText('EAGENT_PERM', `键 ${nestedIssue.key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
          if (nestedIssue) return errorText('EAGENT_PERM', `键 ${nestedIssue.key} 属装载期安全锚点，拒绝修改`)
          const current = readCurrentConfigValue(key)
          // 键不存在/穿过数组元素即拒（拼错键静默成死键会让模型误信「已生效」）
          if (!current.ok) return errorText('EAGENT_MODEL', current.reason)
          const mismatch = settingsValueMismatch(current.value, value, key)
          if (mismatch) return errorText('EAGENT_MODEL', `新值形态与当前配置不符（${mismatch}），请修正后重试`)
          preview.push(`${key}: ${capPreview(JSON.stringify(current.value))} → ${capPreview(JSON.stringify(value))}`)
          normalizedEntries.push([key, value])
        }
        const params: UpdateSettingsActionParams = { patch: Object.fromEntries(normalizedEntries) }
        const card = saveGlobalAction({ kind: 'updateSettings', params, preview })
        return result(JSON.stringify({ ok: true, actionId: card.id, label: card.label, keys: normalizedEntries.map(([key]) => key), message: '确认卡已创建，等待用户确认后写入并热重载' }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `设置修改确认卡失败: ${describeError(err)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// update_mcp_config：MCP 配置全文确认卡
// ---------------------------------------------------------------------------

export function createUpdateMcpConfigTool() {
  return defineTool({
    name: 'update_mcp_config',
    description: `写入 MCP 服务器配置（生成确认卡，用户确认后覆盖 ${INKMIND_DIR}/${C().paths.settingsFile} 的 inkmind-mcp 段并热重载全部服务器）。content 为完整 JSON 文本，支持两种传输：stdio 型 { "servers": { "<名称>": { "command": "npx", "args": ["-y", "包名"], "env": { "KEY": "值" } } } }；streamable-http 型 { "servers": { "<名称>": { "transport": "streamable-http", "url": "https://主机/mcp", "headers": { "Authorization": "Bearer …" } } } }。先读取用户意图，向用户复述将配置的服务器清单。`,
    parameters: {
      content: { type: 'string', required: true, description: 'MCP 服务器配置完整 JSON 文本（servers 表）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { content?: unknown }
        if (typeof raw.content !== 'string' || !raw.content.trim()) return errorText('EAGENT_MODEL', 'content 不能为空')
        // 入口即做 JSON 形状预检（执行时刻还有设置页同款全量校验）：明显坏 JSON 不浪费一次确认卡
        let parsed: unknown
        try {
          parsed = JSON.parse(raw.content)
        } catch (err) {
          return errorText('EAGENT_CONFIG', `content 不是合法 JSON: ${describeError(err)}`)
        }
        const servers = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).servers
          : undefined
        if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return errorText('EAGENT_CONFIG', 'content 缺少 servers 对象')
        const params: UpdateMcpActionParams = { content: raw.content }
        const card = saveGlobalAction({
          kind: 'updateMcp',
          params,
          preview: [`服务器：${Object.keys(servers).join('、') || '（清空全部）'}`, capPreview(raw.content)],
        })
        return result(JSON.stringify({ ok: true, actionId: card.id, label: card.label, servers: Object.keys(servers), message: '确认卡已创建，等待用户确认后写入并热重载' }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `MCP 配置确认卡失败: ${describeError(err)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// manage_skills：技能安装/卸载/绑定确认卡
// ---------------------------------------------------------------------------

export function createManageSkillsTool() {
  return defineTool({
    name: 'manage_skills',
    description: '技能管理（生成确认卡，用户确认后执行）。operation=install：从本会话已挂载的外部目录安装技能包（sourceDir 为已挂载目录绝对路径，目录内须含 SKILL.md 指令文件的技能文件夹，skill.json 清单可选）；operation=uninstall：卸载已安装技能（skillId）；operation=bind：全量设置某代理的技能绑定（agentId + skillIds 数组）；operation=create：按用户口述的新建一个技能（id 为 kebab-case 技能 ID，content 为 SKILL.md 正文且不含 frontmatter，name 可选、description 必填——写清什么情况下应使用该技能；files 为技能包内附加文件数组，每项 {path, content}，用于 references/、scripts/ 等多文件结构——SKILL.md 与 skill.json 由宿主生成，不得放进 files；scripts/ 下 .mjs/.js/.cjs 会自动登记为可执行脚本；bindAgentIds 可同时把新技能绑定给指定代理，一次完成「建技能 + 绑定」）。',
    parameters: {
      operation: { type: 'string', required: true, description: 'install / uninstall / bind / create' },
      sourceDir: { type: 'string', description: 'install：已挂载的技能源目录绝对路径' },
      skillId: { type: 'string', description: 'uninstall：技能 ID' },
      agentId: { type: 'string', description: 'bind：代理 ID' },
      skillIds: { type: 'array', items: { type: 'string' }, description: 'bind：技能 ID 全量列表' },
      id: { type: 'string', description: 'create：技能 ID（kebab-case）' },
      name: { type: 'string', description: 'create：展示名（可选）' },
      description: { type: 'string', description: 'create：技能描述（必填，写清什么情况下应使用该技能）' },
      content: { type: 'string', description: 'create：SKILL.md 正文（不含 frontmatter）' },
      files: {
        type: 'array',
        description: 'create：技能包内附加文件（多文件结构，如 references/清单.md、scripts/check.mjs）；每项为 {path, content}，path 是相对技能包根的 posix 路径。SKILL.md 与 skill.json 由宿主生成，不得出现；scripts/ 下的 .mjs/.js/.cjs 会自动登记为可执行脚本。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: '技能包内相对路径，如 references/清单.md 或 scripts/check.mjs' },
            content: { type: 'string', required: true, description: '文件全文（UTF-8 文本）' },
          },
        },
      },
      bindAgentIds: { type: 'array', items: { type: 'string' }, description: 'create：创建后要绑定的代理 ID 列表（可选）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as {
          operation?: unknown; sourceDir?: unknown; skillId?: unknown; agentId?: unknown; skillIds?: unknown
          id?: unknown; name?: unknown; description?: unknown; content?: unknown; files?: unknown; bindAgentIds?: unknown
        }
        const operation = requireStringParam(raw.operation)
        if (operation !== 'install' && operation !== 'uninstall' && operation !== 'bind' && operation !== 'create') {
          return errorText('EAGENT_MODEL', 'operation 必须是 install / uninstall / bind / create')
        }
        let params: ManageSkillsActionParams
        let preview: string[]
        if (operation === 'create') {
          const id = requireStringParam(raw.id)
          if (!id) return errorText('EAGENT_MODEL', '缺少 id 参数（技能 ID，kebab-case）')
          if (!isKebabSkillId(id)) return errorText('EAGENT_MODEL', '技能 ID 无效（只允许小写字母、数字与连字符）')
          const content = requireStringParam(raw.content)
          if (!content) return errorText('EAGENT_MODEL', '缺少 content 参数（SKILL.md 正文）')
          if (content.length > C().skills.create.maxContentChars) {
            return errorText('EAGENT_MODEL', `技能正文超过 ${C().skills.create.maxContentChars} 字符上限`)
          }
          // 描述是模型侧唯一触发条件：缺失的技能在官方目录里只剩名字，永远无法按需加载。
          const description = requireStringParam(raw.description)
          if (!description) return errorText('EAGENT_MODEL', '缺少 description 参数（写清什么情况下应使用该技能）')
          // 绑定清单元素形态：非字符串条目整体拒绝（静默过滤会把绑定目标悄悄丢掉）
          const parsedBindAgents = parseSkillIdsParam(raw.bindAgentIds ?? [])
          if ('error' in parsedBindAgents) {
            return errorText('EAGENT_MODEL', 'bindAgentIds 必须是字符串数组')
          }
          const parsedFiles = parseSkillFilesParam(raw.files)
          if ('error' in parsedFiles) {
            return errorText('EAGENT_MODEL', parsedFiles.error)
          }
          params = {
            operation,
            id,
            ...(raw.name !== undefined ? { name: String(raw.name) } : {}),
            description,
            content,
            ...(parsedFiles.files.length > 0 ? { files: parsedFiles.files } : {}),
            ...(parsedBindAgents.items.length > 0 ? { bindAgentIds: parsedBindAgents.items as AgentId[] } : {}),
          }
          preview = [`新建技能：${id}（${String(raw.name ?? id)}）`]
          if (parsedBindAgents.items.length > 0) preview.push(`并绑定到代理：${parsedBindAgents.items.join('、')}`)
          if (parsedFiles.files.length > 0) {
            const names = parsedFiles.files.slice(0, 5).map(file => file.path)
            preview.push(`附加文件：${parsedFiles.files.length} 个（${names.join('、')}${parsedFiles.files.length > names.length ? '…' : ''}）`)
          }
          preview.push(`正文长度：${content.length} 字符`)
        } else if (operation === 'install') {
          const sourceDir = requireStringParam(raw.sourceDir)
          if (!sourceDir) return errorText('EAGENT_MODEL', '缺少 sourceDir 参数')
          if (!isAbsolute(sourceDir)) return errorText('EAGENT_PATH', `sourceDir 仅接受绝对路径: ${sourceDir}`)
          // 目录授权判定（global-mount-registry）：只认宿主显式选择的目录与挂载文件所在目录，
          // 授权向下覆盖子项；未挂载路径与祖先目录一律拒绝
          if (!isMountedDir(identity.scope.sessionId, sourceDir)) {
            writeLog('warn', 'agent', `[global-security] skill_source_denied session=${identity.scope.sessionId} path=${sourceDir}`)
            return errorText('EAGENT_PATH', `目录未在本会话挂载，请引导用户通过「添加外部文件」选择该目录: ${sourceDir}`)
          }
          // 目录形态复核：非目录源安装注定失败，建卡入口即拒
          const sourceStat = await stat(sourceDir).catch(() => null)
          if (!sourceStat?.isDirectory()) return errorText('EAGENT_PATH', `技能源路径不存在或不是目录: ${sourceDir}`)
          params = { operation, sourceDir, sessionId: identity.scope.sessionId }
          preview = [`从目录安装技能：${sourceDir}`]
        } else if (operation === 'uninstall') {
          const skillId = requireStringParam(raw.skillId)
          if (!skillId) return errorText('EAGENT_MODEL', '缺少 skillId 参数')
          params = { operation, skillId }
          preview = [`卸载技能：${skillId}`]
        } else {
          const agentId = requireStringParam(raw.agentId)
          if (!agentId) return errorText('EAGENT_MODEL', '缺少 agentId 参数')
          // 元素形态不符即整体拒绝：静默过滤会把 [123] 转译成空数组 = 全量解绑（破坏性语义转译）
          const parsedIds = parseSkillIdsParam(raw.skillIds)
          if ('error' in parsedIds) {
            return errorText('EAGENT_MODEL', parsedIds.error === 'not-array'
              ? 'skillIds 必须是字符串数组（空数组 = 全部解绑）'
              : 'skillIds 含非字符串或空白条目，请核对技能 ID 清单')
          }
          params = { operation, agentId: agentId as AgentId, skillIds: parsedIds.items }
          preview = [`代理 ${agentId} 的技能绑定设为：${parsedIds.items.join('、') || '（全部解绑）'}`]
        }
        const card = saveGlobalAction({ kind: 'manageSkills', params, preview })
        return result(JSON.stringify({ ok: true, actionId: card.id, label: card.label, message: '确认卡已创建，等待用户确认后执行' }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `技能管理确认卡失败: ${describeError(err)}`)
      }
    },
  })
}
// ---------------------------------------------------------------------------
// update_tool_bindings：代理工具权限（绑定表全量替换）
// ---------------------------------------------------------------------------

export function createUpdateToolBindingsTool() {
  return defineTool({
    name: 'update_tool_bindings',
    description: `配置代理的工具权限（生成确认卡，用户确认后写入工作空间 ${INKMIND_DIR}/agents/tool-bindings.json 并热重载）。`
      + `agentId 为目标代理 ID（内置代理或自定义代理）；toolNames 为该代理可见工具的完整清单（全量替换语义：未列入的工具对该代理完全不可见——不出工具目录、不可调用；空数组 = 该代理零工具）。`
      + `工具名用注册表真名（如 read、write、skill、run_skill_script、web_search、chapter_write、mcp__<服务器>__*）。`
      + `先向用户复述将改动的代理与工具清单。`,
    parameters: {
      agentId: { type: 'string', required: true, description: '目标代理 ID（内置代理或自定义代理）' },
      toolNames: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '工具名完整清单（全量替换；未列入者对该代理不可见）',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { agentId?: unknown; toolNames?: unknown }
        const agentId = requireStringParam(raw.agentId)
        if (!agentId) return errorText('EAGENT_MODEL', '缺少 agentId 参数（目标代理 ID）')
        if (!Array.isArray(raw.toolNames)) return errorText('EAGENT_MODEL', '缺少 toolNames 参数（必须是字符串数组）')
        const entries: string[] = []
        for (const item of raw.toolNames) {
          if (typeof item !== 'string' || !item.trim()) return errorText('EAGENT_MODEL', 'toolNames 含非字符串或空白条目')
          entries.push(item.trim())
        }
        const root = await getWorkspaceRoot()
        if (!root) return errorText('EAGENT_SESSION', C().uiMessages.workspaceNotReady)
        const agentDir = join(root, INKMIND_DIR)
        const label = await resolveAgentLabel(agentDir, agentId)
        if (!label) return errorText('EAGENT_MODEL', `代理 ID 无效: ${agentId}`)
        // 归一（与设置页「代理配置 → 工具绑定」保存同源）：非法工具名在建卡前就拒，
        // 不浪费用户一次确认；执行时刻仍会重跑一次（建卡到确认之间注册表可能变化）。
        const normalized = await normalizeAgentToolBindings(agentDir, agentId, entries)
        // 「将移除」必须取该代理的真实存量：自定义代理的绑定在注册表记录内，
        // 读绑定矩阵会恒得空集、预览永远写「无」
        const before = await loadAgentToolBindings(agentDir, agentId)
        const removed = before.filter(name => !normalized.includes(name))
        const params: UpdateToolBindingsActionParams = { agentId, toolNames: normalized }
        const preview = [
          `代理：${label}（${agentId}）`,
          `工具权限：${normalized.length} 个${normalized.length ? `（${normalized.slice(0, C().limits.toolPermissionPreviewCount).join('、')}${normalized.length > C().limits.toolPermissionPreviewCount ? '…' : ''}）` : '（该代理零工具）'}`,
          `将移除：${removed.length ? removed.join('、') : '无'}`,
        ]
        const card = saveGlobalAction({ kind: 'updateToolBindings', params, preview })
        return result(JSON.stringify({
          ok: true,
          actionId: card.id,
          label: card.label,
          agentId,
          toolNames: normalized,
          message: '确认卡已创建，等待用户确认后写入并热重载',
        }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `工具权限配置失败: ${describeError(err)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// factory_reset：恢复出厂设置（清自定义设置 + 出厂重种子；保留小说产物）
// ---------------------------------------------------------------------------

export function createFactoryResetTool() {
  return defineTool({
    name: 'factory_reset',
    description: `恢复出厂设置（生成确认卡，用户确认后清空工作空间自定义设置并重置为出厂基线）。`
      + `清除范围：${INKMIND_DIR} 下的自定义设置（供应商与模型、API Key、代理矩阵、提示词、技能、MCP、会话上下文、界面偏好、种子标记与用户残留文件）、工作空间 AGENTS.md、对话附件目录。`
      + `保留范围：全部小说产物（正文、设定、章纲等创作资产一律不动）。`
      + `这是破坏性操作，必须先向用户复述清除范围与保留范围。`,
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(_args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const preview = [
        `清除：${INKMIND_DIR} 下的自定义设置（供应商/模型/API Key/提示词/技能/MCP/会话上下文/界面偏好）`,
        '清除：工作空间 AGENTS.md 与对话附件目录（由出厂种子重新落盘）',
        '保留：全部小说产物（正文、设定、章纲等创作资产不动）',
      ]
      const card = saveGlobalAction({ kind: 'factoryReset', params: {}, preview })
      return result(JSON.stringify({
        ok: true,
        actionId: card.id,
        label: card.label,
        message: '确认卡已创建，等待用户确认后执行恢复出厂设置',
      }))
    },
  })
}

// ---------------------------------------------------------------------------
// 流水线编排族：list_pipelines（只读）/ create_pipeline（建卡）/ run_pipeline（建卡并等结果）
// / pipeline_status（只读，取执行结果）
// ---------------------------------------------------------------------------

/** 目标小说 → 目录（小说不存在时抛中文原因） */
async function requireNovelCwd(novelId: string): Promise<{ novelId: string; cwd: string; name: string }> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  const record = await getNovelRecord(root, novelId, getAppConfigPath())
  if (!record) throw new Error(`小说不存在：${novelId}`)
  return { novelId: record.id, cwd: record.path, name: record.name }
}

/**
 * 区块树解析（对话建流水线的入参）：
 *   - blocks：JSON 文本（全功能形态：task / loop / group 任意嵌套）；
 *   - tasks：任务快捷形态（数组，每项 { goal, agentId, writes? }，宿主转成扁平任务区块树）。
 * 两者都缺省 = 空区块树（合法的「还没编排」中间态，运行期由编译器硬拒绝）。
 */
function parsePipelineBlocks(raw: unknown): unknown {
  const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const blocks = record.blocks
  const tasks = record.tasks
  if (typeof blocks === 'string' && blocks.trim()) {
    try {
      return JSON.parse(blocks)
    } catch (err) {
      throw new Error(`blocks 不是合法 JSON：${describeError(err)}`)
    }
  }
  if (blocks !== undefined && blocks !== null) return blocks
  if (tasks === undefined || tasks === null) return []
  if (!Array.isArray(tasks)) throw new Error('tasks 必须是数组')
  return tasks.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`tasks[${index}] 必须是对象`)
    const entry = item as Record<string, unknown>
    const goal = requireStringParam(entry.goal)
    const agentId = requireStringParam(entry.agentId)
    if (!goal) throw new Error(`tasks[${index}] 缺少 goal`)
    if (!agentId) throw new Error(`tasks[${index}] 缺少 agentId`)
    const writes = entry.writes
    if (writes !== undefined && writes !== null && !Array.isArray(writes)) throw new Error(`tasks[${index}] 的 writes 必须是数组`)
    return {
      kind: 'task',
      id: `task-${index + 1}`,
      goal,
      agentId,
      ...(Array.isArray(writes) && writes.length > 0 ? { writes: writes.map(String) } : {}),
    }
  })
}

export function createListPipelinesTool() {
  return defineTool({
    name: 'list_pipelines',
    description: '列出某本小说的流水线定义（id、名称、说明、区块数）。只读直调，无确认卡。先用 list_novels 拿小说 id。',
    parameters: {
      novelId: { type: 'string', required: true, description: '小说 ID' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { novelId?: unknown }
        const novelId = requireStringParam(raw.novelId)
        if (!novelId) return errorText('EAGENT_MODEL', '缺少 novelId 参数')
        // 与对外 MCP 的 list_pipelines 同一执行体（能力清单的单一真源）
        const capability = capabilityOf('list_pipelines')
        if (!capability) return errorText('EAGENT_MODEL', '能力清单缺少 list_pipelines')
        return result(capabilityResultText(await capability.run({ novelId })))
      } catch (err) {
        return errorText('EAGENT_MODEL', `流水线清单读取失败: ${describeError(err)}`)
      }
    },
  })
}

export function createCreatePipelineTool() {
  return defineTool({
    name: 'create_pipeline',
    description: `在指定小说里新建流水线（生成确认卡，用户确认后落盘到该书的 ${INKMIND_DIR}/pipelines/）。`
      + `novelId 为目标小说 ID；name 为流水线名称；description 为可选说明。`
      + `编排内容两种写法：tasks（任务快捷形态，数组，每项 { goal, agentId, writes? }，writes 为工作空间相对路径数组）或 blocks（JSON 文本，区块树全功能形态）。`
      + `区块树结构：[{"kind":"task","id":"t1","goal":"任务目标","agentId":"writer","writes":["正文/0001-开端.txt"]},`
      + `{"kind":"loop","id":"l1","source":{"kind":"chapters","from":"body"},"select":{"only":"missing"},"children":[...]}，`
      + `{"kind":"group","id":"g1","mode":"sequence","children":[...]}]；区块 id 只允许字母数字与下划线连字符。`
      + `先向用户复述将创建的流水线结构。持续创作可额外传 authoring 配置（mode=continuous），实际执行单元由规划器按代次生成。`,
    parameters: {
      novelId: { type: 'string', required: true, description: '目标小说 ID' },
      name: { type: 'string', required: true, description: '流水线名称' },
      description: { type: 'string', description: '流水线说明（可选）' },
      tasks: {
        type: 'array',
        description: '任务快捷形态：[{ goal, agentId, writes? }]（与 blocks 二选一，blocks 优先）',
        items: {
          type: 'object',
          properties: {
            goal: { type: 'string', required: true, description: '任务目标' },
            agentId: { type: 'string', required: true, description: '执行代理 ID' },
            writes: { type: 'array', description: '产物路径（工作空间相对）', items: { type: 'string' } },
          },
          additionalProperties: false,
        },
      },
      blocks: { type: 'string', description: '区块树 JSON 文本（全功能形态，与 tasks 二选一）' },
      authoring: { type: 'json', description: '持续创作配置（可选）：阶段、评估/完成核验区块与代次上限；实际计划按代次动态生成' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { novelId?: unknown; name?: unknown; description?: unknown; tasks?: unknown; blocks?: unknown; authoring?: unknown }
        const novelId = requireStringParam(raw.novelId)
        if (!novelId) return errorText('EAGENT_MODEL', '缺少 novelId 参数')
        const name = requireStringParam(raw.name)
        if (!name) return errorText('EAGENT_MODEL', '缺少 name 参数（流水线名称）')
        const description = requireStringParam(raw.description)
        const { name: novelName } = await requireNovelCwd(novelId)
        const parsed = parsePipelineBlocks(raw)
        // 建卡前先过一遍定义校验：非法区块不浪费用户一次确认
        const blocks = validatePipelineBlocks(parsed, { allowEmpty: true })
        const authoring = validateAuthoringConfig(raw.authoring, blocks)
        const root = await getWorkspaceRoot()
        if (!root) return errorText('EAGENT_SESSION', C().uiMessages.workspaceNotReady)
        const agentDir = join(root, INKMIND_DIR)
        await assertBlockAgentsRegistered(agentDir, blocks)
        const params: CreatePipelineActionParams = {
          novelId,
          name,
          ...(description ? { description } : {}),
          blocks,
          ...(authoring ? { authoring } : {}),
        }
        const preview = [
          `小说：${novelName}`,
          `流水线名称：${name}`,
          description ? `说明：${description}` : '说明：（无）',
          ...(authoring
            ? [`模式：持续创作（${authoring.stages.length} 个阶段，最多 ${authoring.maxGenerations} 代；执行单元按代次动态规划）`]
            : [`区块数：${blocks.length}`]),
          ...describeBlocks(blocks),
        ]
        const card = saveGlobalAction({ kind: 'createPipeline', params, preview })
        return result(JSON.stringify({
          ok: true,
          actionId: card.id,
          label: card.label,
          novelId,
          blockCount: blocks.length,
          message: '确认卡已创建，等待用户确认后落盘',
        }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `创建流水线失败: ${describeError(err)}`)
      }
    },
  })
}

/** 区块树摘要行（确认卡预览用：任务行给目标与产物，其余行给形态） */
function describeBlocks(blocks: readonly PipelineBlock[]): string[] {
  const lines: string[] = []
  const walk = (nodes: readonly PipelineBlock[], depth: number): void => {
    for (const node of nodes) {
      const indent = '  '.repeat(depth)
      if (node.kind === 'task') {
        const writes = node.writes?.length ? ` → ${node.writes.join('、')}` : ''
        lines.push(`${indent}任务：${node.goal}（${node.agentId}${writes}）`)
        continue
      }
      if (node.kind === 'loop') {
        lines.push(`${indent}循环：来源 ${node.source.kind}${node.select?.only ? `（仅 ${node.select.only}）` : ''}`)
        walk(node.children, depth + 1)
        continue
      }
      lines.push(`${indent}分组：${node.mode === 'parallel' ? '并发' : '顺序'}`)
      walk(node.children, depth + 1)
    }
  }
  walk(blocks, 0)
  return lines.slice(0, C().limits.pipelineTreeSummaryLines)
}

export function createRunPipelineTool() {
  return defineTool({
    name: 'run_pipeline',
    description: `运行某本小说的流水线（生成确认卡，用户确认后启动无人值守运行，产物直写并留版本历史）。`
      + `novelId 为目标小说 ID；pipelineId 为流水线 ID（先用 list_pipelines 查）；input 为本次运行的补充构想/要求（可选）；`
      + `limit 为范围数量（前 N 项 / 后 N 项 / 第 M–N 项的项数）、from 为范围起点（第 M 项起，1 基；只给 from 不给 limit 时 = 后 N 项）（可选）；`
      + `only 为范围覆盖「all / missing / unsatisfied（全部 / 仅缺失 / 仅判定不过）」（可选）。`
      + `运行是无人工闸的：单元失败只记账、不阻断后续，运行终态最多 partial；执行完成后确认卡会给出运行结果（终态、各单元状态与产物清单）。`,
    parameters: {
      novelId: { type: 'string', required: true, description: '目标小说 ID' },
      pipelineId: { type: 'string', required: true, description: '流水线 ID' },
      input: { type: 'string', description: '运行输入（补充构想/要求）' },
      limit: { type: 'number', description: '范围数量：前 N 项 / 后 N 项 / 第 M–N 项的项数' },
      from: { type: 'number', description: '范围起点：第 M 项起（1 基）；只给 from 不给 limit 时 = 后 N 项' },
      only: { type: 'string', description: '范围覆盖：all / missing / unsatisfied' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { novelId?: unknown; pipelineId?: unknown; input?: unknown; limit?: unknown; from?: unknown; only?: unknown }
        const novelId = requireStringParam(raw.novelId)
        if (!novelId) return errorText('EAGENT_MODEL', '缺少 novelId 参数')
        const pipelineId = requireStringParam(raw.pipelineId)
        if (!pipelineId) return errorText('EAGENT_MODEL', '缺少 pipelineId 参数')
        const input = requireStringParam(raw.input)
        if (raw.limit !== undefined && raw.limit !== null && (!Number.isInteger(raw.limit) || (raw.limit as number) < 0)) {
          return errorText('EAGENT_MODEL', 'limit 必须是非负整数（0 = 本轮不产出章节）')
        }
        if (raw.from !== undefined && raw.from !== null && (!Number.isInteger(raw.from) || (raw.from as number) < 1)) {
          return errorText('EAGENT_MODEL', 'from 必须是 ≥1 的整数')
        }
        const only = requireStringParam(raw.only)
        if (only && only !== 'all' && only !== 'missing' && only !== 'unsatisfied') {
          return errorText('EAGENT_MODEL', 'only 只能是 all / missing / unsatisfied')
        }
        const { cwd, name: novelName } = await requireNovelCwd(novelId)
        const pipeline = await getPipeline(cwd, novelId, pipelineId)
        if (!pipeline) return errorText('EAGENT_MODEL', `流水线不存在：${pipelineId}`)
        const params: RunPipelineActionParams = {
          novelId,
          pipelineId,
          ...(input ? { input } : {}),
          ...(raw.limit === undefined || raw.limit === null ? {} : { limit: raw.limit as number }),
          ...(raw.from === undefined || raw.from === null ? {} : { from: raw.from as number }),
          ...(only ? { only: only as RunPipelineActionParams['only'] } : {}),
        }
        const preview = [
          `小说：${novelName}`,
          `流水线：${pipeline.name}（${pipelineId}）`,
          pipeline.authoring
            ? '执行方式：持续创作（实际单元由规划器按代次生成，首次启动的 unitKeys 为空）'
            : `区块数：${pipeline.blocks.length}`,
          input ? `运行输入：${input}` : '运行输入：（无）',
          only ? `范围：仅 ${only}` : '范围：默认',
          raw.from === undefined || raw.from === null
            ? raw.limit === undefined || raw.limit === null ? '位置区间：（默认）' : `位置区间：前 ${raw.limit} 项`
            : raw.limit === undefined || raw.limit === null ? `位置区间：后 ${raw.from} 项` : `位置区间：第 ${raw.from} 题起共 ${raw.limit} 项`,
        ]
        const card = saveGlobalAction({ kind: 'runPipeline', params, preview })
        return result(JSON.stringify({
          ok: true,
          actionId: card.id,
          label: card.label,
          novelId,
          pipelineId,
          message: '确认卡已创建，等待用户确认后启动运行',
        }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `运行流水线失败: ${describeError(err)}`)
      }
    },
  })
}

export function createPipelineStatusTool() {
  return defineTool({
    name: 'pipeline_status',
    description: '按 runId 查询流水线运行结果（终态、各单元状态、产物清单、终止原因、token 用量）。只读直调，无确认卡。运行中的运行读内存态，终态读运行记录。',
    parameters: {
      novelId: { type: 'string', required: true, description: '小说 ID' },
      runId: { type: 'string', required: true, description: '运行 ID' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { novelId?: unknown; runId?: unknown }
        const novelId = requireStringParam(raw.novelId)
        if (!novelId) return errorText('EAGENT_MODEL', '缺少 novelId 参数')
        const runId = requireStringParam(raw.runId)
        if (!runId) return errorText('EAGENT_MODEL', '缺少 runId 参数')
        // 与对外 MCP 的 pipeline_status 同一执行体（能力清单的单一真源）
        const capability = capabilityOf('pipeline_status')
        if (!capability) return errorText('EAGENT_MODEL', '能力清单缺少 pipeline_status')
        return result(capabilityResultText(await capability.run({ novelId, runId })))
      } catch (err) {
        return errorText('EAGENT_MODEL', `运行状态查询失败: ${describeError(err)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// list_novels：小说清单只读直调（delegate_task 的目标定位用，无确认卡）
// ---------------------------------------------------------------------------

export function createListNovelsTool() {
  return defineTool({
    name: 'list_novels',
    description: '列出工作空间全部小说（id 与书名，供 delegate_task 定位目标小说）。只读直调，无确认卡。',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(_args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        // 与对外 MCP 的 list_novels 同一执行体（能力清单的单一真源）；本工具只裁剪出 id/书名
        const capability = capabilityOf('list_novels')
        if (!capability) return errorText('EAGENT_MODEL', '能力清单缺少 list_novels')
        const novels = await capability.run({}) as Array<{ id: string; name: string }>
        return result(JSON.stringify({ novels: novels.map(novel => ({ id: novel.id, name: novel.name })) }))
      } catch (err) {
        const message = describeError(err)
        if (message === C().uiMessages.workspaceNotReady) return errorText('EAGENT_MODEL', C().uiMessages.workspaceNotReady)
        return errorText('EAGENT_MODEL', `小说清单读取失败: ${message}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// delegate_task：跨代理委派直调（global-delegate 另起目标小说的目标代理会话跑完；
// 进度以子会话卡片回调用方对话，问答卡落归属窗口；完成返回汇总，调用方负责告知书名）。
// 两个作用域共用同一工具：列表页会话经 novelId 定位目标书，小说域会话固定委派到当前书
// （传 novelId 一律拒绝——小说内会话不得借委派跨书改写别人的作品）。
// 委派权口径与其它工具一致：绑定表勾了才可见，宿主在执行前做一次权威复核。
// ---------------------------------------------------------------------------

export function createDelegateTaskTool() {
  return defineTool({
    name: 'delegate_task',
    description: `把一件边界清晰的整件事交给目标小说的指定代理直做到完成（写文件/跑技能/问答均可；进度以子会话卡片呈现）。agentId 为目标代理 ID（小说域代理，如 general、writer、worldview、outline）；task 为具体要求；skillIds 可选。小说工作台内调用时目标就是当前书，不要传 novelId；列表页调用时才需要 novelId（经 list_novels 查询，重名时先用 ask_user_question 消歧）。执行完毕后在回复中告知用户书名、引导其在小说列表手动点击进入（不要承诺自动开窗，你没有开窗能力）。外部小说导入由 import_novel / import_place / import_finish 三个工具在本会话内走完，不要再委派出去重做。`,
    parameters: {
      novelId: { type: 'string', description: '目标小说 ID（仅列表页会话需要；小说工作台内不要传）' },
      agentId: { type: 'string', required: true, description: '目标代理 ID（小说域代理，如 general、writer、worldview）' },
      task: { type: 'string', required: true, description: '具体任务要求' },
      skillIds: { type: 'array', items: { type: 'string' }, description: '预载技能 ID（可选）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { novelId?: unknown; agentId?: unknown; task?: unknown; skillIds?: unknown }
        const agentId = requireStringParam(raw.agentId)
        if (!agentId) return errorText('EAGENT_MODEL', '缺少 agentId 参数')
        if (typeof raw.task !== 'string' || !raw.task.trim()) return errorText('EAGENT_MODEL', 'task 不能为空')
        if (raw.task.length > C().validation.chatTextMaxLength) return errorText('EAGENT_MODEL', 'task 超出长度上限')
        const skillIds: string[] = []
        if (raw.skillIds !== undefined) {
          const parsedIds = parseSkillIdsParam(raw.skillIds)
          if ('error' in parsedIds) {
            return errorText('EAGENT_MODEL', parsedIds.error === 'not-array' ? 'skillIds 必须是字符串数组' : 'skillIds 含非字符串或空白条目')
          }
          skillIds.push(...parsedIds.items)
        }
        // 动态加载例外（静态不可行）：global-delegate 经 createDshSession 依赖 dsh-runtime，
        // 而 dsh-runtime 静态依赖 dsh-tools、dsh-tools 静态依赖本模块——静态引用将形成
        // dsh-runtime → dsh-tools → global-tools → global-delegate → dsh-runtime 装载环。
        // 执行时刻加载（模块缓存常驻，单次开销可忽略）。
        const { runDelegatedNovelTask } = await import('./global-delegate.js')
        const relay = identity.onSubSessionEvent
        const outcome = await runDelegatedNovelTask({
          ...(raw.novelId === undefined || raw.novelId === null ? {} : { novelId: requireStringParam(raw.novelId) ?? '' }),
          agentId,
          task: raw.task,
          ...(skillIds.length > 0 ? { skillIds } : {}),
          ...(relay ? { onSubSessionEvent: relay } : {}),
          ...(exec.signal ? { signal: exec.signal } : {}),
          callerAgentId: identity.agentId,
          // 会话域按工具域（toolDomain）裁决而非对话宿主面（hostSurface）：外部 MCP / 委派会话
          // 的文件域是目标小说，对话面却挂在列表窗；按 hostSurface 会把小说域会话误当列表页
          // 全局助手，从而放行任意 novelId 的跨书委派。
          callerDomain: identity.toolDomain ?? (identity.scope.hostSurface === 'list' ? 'list' : 'novel'),
          callerNovelId: identity.scope.novelId,
          callerTools: identity.allowedTools,
        })
        writeLog('info', 'main', `[global-tools] 委派完成 novel=${outcome.novelId} agent=${agentId} writes=${outcome.fileChanges.length}`)
        return result(JSON.stringify({
          ok: true,
          novelId: outcome.novelId,
          writes: outcome.fileChanges.length,
          summary: outcome.text.slice(0, C().globalAssistant.actionPreviewMaxChars),
        }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `委派任务失败: ${describeError(err)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 导入工具族：import_novel（建匿名书 + 全量镜像 + 候选表）/ import_place（按计划逐字搬运）/ import_finish（收口）
// ---------------------------------------------------------------------------

export function createImportNovelTool() {
  return defineTool({
    name: 'import_novel',
    description: '导入外部小说第 1 步：建一本匿名小说，把用户选中的外部文件或目录全量逐字节镜像进该书资料库，并产出章节候选表供你裁决。只认宿主 UI 已为当前会话登记导入授权的来源路径，sources 必须逐项匹配登记路径。回执含 novelId、可读路径前缀（readPrefix / projectionReadPrefix）、候选表与复制台账位置；书已由本步建好，禁止再调 create_novel 或用章节草稿重写。识别书名、裁决章节边界、搬运正文与归纳设计层由你按流程继续完成，最后调用 import_finish 收口。',
    parameters: {
      sources: { type: 'array', required: true, items: { type: 'string' }, description: '宿主 UI 已登记的导入来源绝对路径清单（文件或目录，逐项匹配）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { sources?: unknown }
        if (!Array.isArray(raw.sources) || raw.sources.length === 0) return errorText('EAGENT_MODEL', 'sources 不能为空（需用户提示词给出原稿路径）')
        if (raw.sources.length > C().limits.externalPickMaxFileCount) return errorText('EAGENT_MODEL', C().uiMessages.importExternalSourcesExceeded)
        const requestedSources: string[] = []
        for (const item of raw.sources) {
          if (typeof item !== 'string' || !item.trim()) return errorText('EAGENT_MODEL', 'sources 含非字符串或空白条目')
          const abs = item.trim()
          if (!isAbsolute(abs)) return errorText('EAGENT_PATH', `${C().uiMessages.importExternalInvalidPath}: ${abs}`)
          requestedSources.push(abs)
        }
        // 导入授权先于任何 stat：未登记路径既不能触发置备，也不能借工具探测任意绝对路径是否存在。
        const intent = resolveImportIntent(identity.scope.sessionId, requestedSources)
        if (!intent) {
          writeLog('warn', 'agent', `[global-security] import_denied reason=intent_missing session=${identity.scope.sessionId} requested=${requestedSources.length}`)
          return errorText('EAGENT_PERM', '原稿来源未在当前会话获得宿主导入授权')
        }
        const sources: string[] = []
        for (const abs of intent.paths) {
          const info = await stat(abs).catch(() => null)
          if (!info) {
            writeLog('warn', 'agent', `[global-security] import_source_missing session=${identity.scope.sessionId} path=${abs}`)
            return errorText('EAGENT_PATH', `原稿路径不存在: ${abs}`)
          }
          sources.push(abs)
        }
        const staging = await stageImport(sources, { signal: exec.signal, ownerTaskId: identity.scope.taskId })
        // 置备成功即消费 intent：同一批来源不得二次建书（建书无界，本步是唯一闸门）。
        // 返回值必须检查——并发双发时只有一个调用能消费成功；
        // 落败方不得继续，刚建的占位书同步清理，否则留下重复书。
        // 置备失败时上面的 catch 已早退，intent 保持未消费，修复后可重试。
        if (!commitImportIntent(identity.scope.sessionId, sources)) {
          const root = await getWorkspaceRoot()
          if (root) {
            await deleteNovel(root, staging.novelId, true, getAppConfigPath()).catch(cleanError => {
              writeLog('warn', 'main', `[import_novel] 授权失效清理占位书未竟 novel=${staging.novelId}: ${describeError(cleanError)}`)
            })
          }
          abandonStagedImport(staging.novelId)
          writeLog('warn', 'agent', `[global-security] import_denied reason=intent_unavailable session=${identity.scope.sessionId} novel=${staging.novelId}`)
          return errorText('EAGENT_PERM', '原稿来源的导入授权已被其他调用消费或会话已清空，本次导入未启动（占位书已清理）')
        }
        writeLog('info', 'agent', `[import_novel] 置备完成 novel=${staging.novelId} 源=${sources.length} 可读文本=${staging.usableTextCount}`)
        // 路径形态是本步最容易踩的坑：会话 cwd 是工作空间根，小说内文件一律要带小说目录前缀；
        // 不给足前缀时模型会「读不到 → 自行建书重写」（真机 e2e 实测发生过），故回执显式给出两种前缀。
        const readPrefix = `${staging.novelDir}/${staging.sourceDirRel}`
        const projectionReadPrefix = `${readPrefix}/${C().novelImport.textDir}`
        return result(JSON.stringify({
          ok: true,
          novelId: staging.novelId,
          novelDir: staging.novelDir,
          sourceDirRel: staging.sourceDirRel,
          /** 读台账/写计划的工作空间相对前缀（read/write 工具用） */
          readPrefix,
          /** 读文本投影的工作空间相对前缀（候选表 text 字段拼在它后面） */
          projectionReadPrefix,
          manifestFileRel: staging.manifestFileRel,
          candidateFileRel: staging.candidateFileRel,
          usableTextCount: staging.usableTextCount,
          duplicateCount: staging.duplicateCount,
          archiveOnlyCount: staging.archiveOnlyCount,
          candidates: staging.candidates,
          message: `置备完成：原稿已全量镜像进资料库，候选表随回执给出，书已由本步建好。会话 cwd 是工作空间根——读台账/投影与写计划都要带小说目录前缀：台账「${readPrefix}/…」、文本投影「${projectionReadPrefix}/<候选表 text 字段>」、计划写「${readPrefix}/搬运计划.json」（import_place 的 planPath 则用小说相对路径「${staging.sourceDirRel}/搬运计划.json」，计划里的 source 写候选表 text 原值）。禁止再调 create_novel 或用章节草稿重写正文：正文一律由 import_place 从文本投影逐字搬运。继续识别书名、裁决章节边界、写搬运计划并调用 import_place，完成后调用 import_finish。`,
        }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `导入小说置备失败: ${describeError(err)}`)
      }
    },
  })
}

/**
 * import_place：按搬运计划把原稿行区间逐字搬进正文 / 设计层（程序搬运，模型不逐字复述）。
 * 计划文件路径相对小说根；源路径只认置备台账登记的文本投影，落盘后逐条回读校验，
 * 内容与源区间不一致即拒收该条并在回执里列出。
 */
export function createImportPlaceTool() {
  return defineTool({
    name: 'import_place',
    description: '导入外部小说第 2 步：按搬运计划把原稿内容逐字搬进正文与设计层。计划是一份 JSON 文件，写在小说目录内（相对路径由你给出），内容含书名、章节行区间与设计稿搬运项。搬运由程序按行号从置备的文本投影取原文落盘，不经模型改写；回读校验不符的条目会被拒收并逐条回报。',
    parameters: {
      novelId: { type: 'string', required: true, description: 'import_novel 回执里的 novelId' },
      planPath: { type: 'string', required: true, description: '搬运计划文件的小说相对 posix 路径（通常是资料库/导入原稿/搬运计划.json）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { novelId?: unknown; planPath?: unknown }
        const novelId = requireStringParam(raw.novelId)
        if (!novelId) return errorText('EAGENT_MODEL', 'novelId 缺失或非法')
        const planPath = requireStringParam(raw.planPath)
        if (!planPath || !isSafeRelativePath(planPath)) return errorText('EAGENT_PATH', 'planPath 必须是小说目录内的相对 posix 路径')
        // 归属校验发生在读盘前：只能对自己任务发起的在途导入执行搬运
        assertActiveImport(novelId, identity.scope.taskId)
        const placed = await placeImportFromDisk({
          novelId,
          planPath,
          agentId: identity.agentId,
          taskId: identity.scope.taskId,
          signal: exec.signal,
          recordVersion: true,
        })
        return result(JSON.stringify({ ok: true, planPath: placed.planPath, ...placed.outcome }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `搬运失败: ${describeError(err)}`)
      }
    },
  })
}

/** import_finish：导入收口（清除导入态 / 标记未完成），让这本书可以进入工作空间。 */
export function createImportFinishTool() {
  return defineTool({
    name: 'import_finish',
    description: '导入外部小说最后一步：收口导入状态。识别与搬运都做完后调用 outcome=done（清除导入态，小说可正常进入）；中途放弃或仍有未完成项时调用 outcome=unfinished（标记未完成，仍可进入查看已落盘内容）。宿主按搬运校验台账核对 done：有条目未搬运成功或台账缺失会拒绝收口，需先修计划重跑 import_place。收口后请在回复里向用户说明书名、章节数、归纳了哪些设计层、以及哪些内容没有迁入。',
    parameters: {
      novelId: { type: 'string', required: true, description: 'import_novel 回执里的 novelId' },
      outcome: { type: 'string', required: true, description: 'done = 导入完成；unfinished = 未完成' },
      note: { type: 'string', description: '收口备注（未完成原因 / 缺项说明，可省）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = requireIdentity(exec)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { novelId?: unknown; outcome?: unknown; note?: unknown }
        const novelId = requireStringParam(raw.novelId)
        if (!novelId) return errorText('EAGENT_MODEL', 'novelId 缺失或非法')
        if (raw.outcome !== 'done' && raw.outcome !== 'unfinished') {
          return errorText('EAGENT_MODEL', 'outcome 只能是 done 或 unfinished')
        }
        const outcome = raw.outcome
        const note = requireStringParam(raw.note) ?? undefined
        await finishImport(novelId, outcome, note, identity.scope.taskId)
        return result(JSON.stringify({ ok: true, novelId, outcome }))
      } catch (err) {
        return errorText('EAGENT_MODEL', `导入收口失败: ${describeError(err)}`)
      }
    },
  })
}

/** 注册全局助手工具集（dsh 引导时与文件工具同点位注册一次；同名重复注册 dsh 直接抛错）。
 *  里面的工具分两类作用域：全局组（建书/导入/设置/技能/清单）只在列表页会话可见；
 *  delegate_task 属多代理编排组，两个作用域都可授权 */
export function registerGlobalAssistantTools(ctx: {
  tools: { register: (definition: never) => () => void }
}): () => void {
  const disposers: Array<() => void> = [
    ctx.tools.register(createSaveDraftTool() as never),
    ctx.tools.register(createCreateNovelTool() as never),
    ctx.tools.register(createCreateScreenplayTool() as never),
    ctx.tools.register(createUpdateAppSettingsTool() as never),
    ctx.tools.register(createUpdateMcpConfigTool() as never),
    ctx.tools.register(createManageSkillsTool() as never),
    ctx.tools.register(createUpdateToolBindingsTool() as never),
    ctx.tools.register(createFactoryResetTool() as never),
    ctx.tools.register(createListPipelinesTool() as never),
    ctx.tools.register(createCreatePipelineTool() as never),
    ctx.tools.register(createRunPipelineTool() as never),
    ctx.tools.register(createPipelineStatusTool() as never),
    ctx.tools.register(createListNovelsTool() as never),
    ctx.tools.register(createDelegateTaskTool() as never),
    ctx.tools.register(createImportNovelTool() as never),
    ctx.tools.register(createImportPlaceTool() as never),
    ctx.tools.register(createImportFinishTool() as never),
    // 工作空间级能力工具（与对外 MCP 同一份能力清单；MCP 能做的这里默认全都能做）
    ...createGlobalCapabilityTools().map(tool => ctx.tools.register(tool as never)),
  ]
  return () => { for (const dispose of disposers) dispose() }
}

