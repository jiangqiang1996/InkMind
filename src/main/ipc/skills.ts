// 15-skills 技能管理 IPC 处理器
import { ipcMain } from 'electron'
import { C, compiledRegex } from '../../shared/app-config.js'
import { listSkillFiles, listSkillTree, readSkillFileText, loadSkillBindings, loadDisabledSkills, saveSkillBindings, installSkillsFromDirectory, uninstallSkill, resolveSkillsForAgent, resolveSkillEnableStates, setSkillDisabled } from '../skills/skills-manager.js'
import { invalidateFlavorLexiconCache } from '../skills/body-inspect-context.js'
import { agentLabels, type AgentId } from '../../shared/types/agent.js'
import { isGeneralAgentId } from '../../shared/work-kind.js'
import { findCustomAgent } from '../fs/custom-agent-store.js'
import type { WindowManager } from '../window-manager.js'
import { requireRecord, requireString } from './validation.js'
import { assertAgentScopeForSender } from './agent-scope.js'
import { projectKindOfEvent } from './project-kind-of.js'
import { writeLog } from '../logger.js'
import { requireInkmindDir } from './workspace-dir.js'

// windowManager 用于技能变更（安装/卸载/绑定保存）后的跨窗口广播（见 SKILL_BINDINGS_SAVE），与其他 registerXxxIpc 保持统一签名（见 ipc/index.ts 的统一注册循环）
export function registerSkillsIpc(windowManager: WindowManager): void {
  // sender 归属校验（usage.ts authorize 同口径）：5 个技能频道此前对任意 webContents 开放，
  // 任一受信窗口之外的来源（含被攻陷页面的意外上下文）都可装卸技能/改绑定——统一拒绝非本应用窗口
  const requireKnownRenderer = (event: Electron.IpcMainInvokeEvent): void => {
    if (!windowManager.isKnownRenderer(event.sender)) throw new Error('窗口未授权访问技能管理')
  }

  const requireAgentId = (value: unknown, message: string): AgentId => {
    if (typeof value !== 'string' || !Object.hasOwn(agentLabels(), value)) throw new Error(message)
    return value as AgentId
  }

  /** 技能 ID 校验：requireString（非空/去空白/超长/内嵌 \0）+ 形状真源
   *  validation.kebabSkillIdPattern（与安装闸门、官方注册表同一把尺：非 kebab 的技能
   *  既装不进也加载不了，绑定/停用/读取都只面向真实可加载的 ID） */
  const requireSkillId = (value: unknown): string => {
    const id = requireString(value, '技能绑定格式无效')
    if (!compiledRegex(C().validation.kebabSkillIdPattern).test(id)) throw new Error('技能绑定格式无效')
    return id
  }

  /** 技能查询可用代理（SKILL_FOR_AGENT 专用）：内置 labels ∪ 工作空间自定义注册表；
   *  绑定保存（SKILL_BINDINGS_SAVE）仍限内置键面——自定义代理技能集存于注册记录内 skills */
  const requireQueryableAgentId = async (value: unknown, message: string): Promise<string> => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(message)
    if (Object.hasOwn(agentLabels(), value)) return value
    const agentDir = await requireInkmindDir()
    if (!(await findCustomAgent(agentDir, value))) throw new Error(message)
    return value
  }

  // 已安装技能 + 各代理绑定状态 + 逐技能启用态；剥离 instruction 正文（SKILL_FOR_AGENT 同款先例）：
  // 渲染层仅消费清单字段，避免每次加载把全部 SKILL.md 正文序列化进渲染进程。
  // 启用态来自 skills-manager 的单点推导（面板显示与运行时可见性同源，杜绝展示漂移）
  ipcMain.handle(C().ipcChannels.SKILL_LIST, async event => {
    requireKnownRenderer(event)
    const agentDir = await requireInkmindDir()
    const [skills, bindings, states, disabled] = await Promise.all([
      listSkillFiles(agentDir),
      loadSkillBindings(agentDir),
      resolveSkillEnableStates(agentDir),
      loadDisabledSkills(agentDir),
    ])
    return {
      skills: skills.map(({ id, name, description, version, author, source, projectKind }) => {
        const state = states.get(id)
        return {
          id,
          name,
          description,
          version,
          author,
          source,
          // 设置页按通用/全局/小说/剧本分类展示的唯一依据（缺省 = 小说，与运行时口径一致）
          projectKind: projectKind ?? 'novel',
          disabledState: state?.state ?? 'on',
        }
      }),
      bindings,
      disabled,
    }
  })

  // 设置技能停用态：显式关停 / 恢复启用（无凭据闸门，停用清单只记显式意图）
  ipcMain.handle(C().ipcChannels.SKILL_DISABLED_SET, async (event, data) => {
    requireKnownRenderer(event)
    const agentDir = await requireInkmindDir()
    const input = requireRecord(data, '技能停用参数无效')
    const skillId = requireSkillId(input.skillId)
    // 显式布尔契约：'true'/1/缺省不得被静默当成 false（那会把已停用技能重新启用并回 success）
    if (typeof input.disabled !== 'boolean') throw new Error('技能停用参数无效：disabled 必须是布尔值')
    await setSkillDisabled(agentDir, skillId, input.disabled)
    // 停用/启用立即影响 AI 味词库的可用性：清掉已解析缓存，否则工作流仍拿停用技能的词库出结论
    invalidateFlavorLexiconCache()
    // 停用态改动后其余已打开窗口的技能目录与代理配置都要跟着收口
    windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
    return { success: true }
  })

  // 解析某代理当前可用的技能（general 豁免为全部技能）；斜杠技能提示的数据源
  ipcMain.handle(C().ipcChannels.SKILL_FOR_AGENT, async (event, data) => {
    requireKnownRenderer(event)
    const agentDir = await requireInkmindDir()
    // requireRecord 统一口径（SKILL_INSTALL/SKILL_UNINSTALL 同款）：null/数组/非对象一律拒为参数无效
    const input = requireRecord(data, '技能查询参数无效')
    const agentId = await requireQueryableAgentId(input.agentId, '技能查询参数无效')
    // 两侧共用通道：作用域按 sender 窗口裁决（列表页查 global 代理技能合法，作品窗查 list 域代理拒绝）
    await assertAgentScopeForSender(windowManager, event, agentId)
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    const cwd = novelId && typeof windowManager.getNovelCwd === 'function' ? windowManager.getNovelCwd(novelId) : null
    const projectKind = cwd ? await projectKindOfEvent(windowManager, event, cwd) : undefined
    const skills = await resolveSkillsForAgent(agentDir, agentId, { projectKind: projectKind ?? null })
    // 与官方注册表目录同一过滤口径：无描述的技能没有触发条件，模型永远无法按需加载，
    // 斜杠提示也不应把它列出来（否则用户选中后官方 get() 查不到正文）。
    return {
      skills: skills
        .filter(skill => skill.description.trim() !== '')
        .map(skill => ({ id: skill.id, name: skill.name, description: skill.description, version: skill.version }))
    }
  })

  // 从本地目录安装技能包（含 SKILL.md 的目录或 <技能名>.md 单文件；skill.json 清单可选）
  // 技能目录树（设置页左栏）：逐技能包递归出文件树，供只读编辑器定位。
  // 只回结构与体量，不回任何文件内容——内容经 SKILL_FILE_READ 按需单文件读取，
  // 避免一次性把全部技能正文序列化进渲染进程。
  ipcMain.handle(C().ipcChannels.SKILL_TREE, async event => {
    requireKnownRenderer(event)
    const agentDir = await requireInkmindDir()
    return listSkillTree(agentDir)
  })

  // 技能包内单个文本文件的只读读取（设置页右栏）：越界/链接/非文本/超限由
  // skills-manager 统一拒绝（中文原因），IPC 层只做入参形状校验。
  ipcMain.handle(C().ipcChannels.SKILL_FILE_READ, async (event, data: unknown) => {
    requireKnownRenderer(event)
    const input = requireRecord(data, '技能文件参数无效')
    const skillId = requireSkillId(input.skillId)
    const relPath = requireString(input.path, '技能文件路径无效', C().validation.skillFileReadPathMaxLength)
    const agentDir = await requireInkmindDir()
    return { content: await readSkillFileText(agentDir, skillId, relPath) }
  })

  ipcMain.handle(C().ipcChannels.SKILL_INSTALL, async (event, data) => {
    requireKnownRenderer(event)
    const agentDir = await requireInkmindDir()
    const input = requireRecord(data, '技能安装参数无效')
    // requireString：拒绝非字符串/空白串/超长（本地路径上限 relativePathMaxLength，与相对路径校验同口径）/内嵌 \0
    const result = await installSkillsFromDirectory(agentDir, requireString(input.sourceDir, '技能安装参数无效', C().validation.relativePathMaxLength))
    // 词库来自技能包：装卸后必须重解析（停用/覆盖安装同一路径的词库内容也会变）
    invalidateFlavorLexiconCache()
    // 安装成功留痕（导入类变更须可追溯）：记录计数与技能 ID 清单，不记源目录外的敏感内容
    writeLog('info', 'main', `技能安装完成 installed=${result.installed.length} skipped=${result.skipped.length} warnings=${result.warnings.length}${result.installed.length > 0 ? ` ids=${result.installed.map(skill => skill.id).join(',')}` : ''}`)
    for (const warning of result.warnings) writeLog('warn', 'main', `[skills] 安装残留清理失败 name=${warning.name} reason=${warning.reason}`)
    // 落盘即跨窗口广播（与 SKILL_BINDINGS_SAVE、global-assistant 同车道口径）：其余已打开窗口的
    // reloadSkills 由 skillBindings 广播驱动，不广播则新装技能要等切换代理/重开窗口才可见
    if (result.installed.length > 0) windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
    return result
  })

  ipcMain.handle(C().ipcChannels.SKILL_UNINSTALL, async (event, data) => {
    requireKnownRenderer(event)
    const agentDir = await requireInkmindDir()
    const input = requireRecord(data, '技能卸载参数无效')
    // requireString：拒绝非字符串/空白串/超长（默认 255 覆盖技能 ID 的 64 上限）/内嵌 \0；ID 形状由 uninstallSkill 的技能 ID 正则校验兜底
    await uninstallSkill(agentDir, requireString(input.skillId, '技能卸载参数无效'))
    // 卸载即删除技能包（词库随包消失）：已缓存解析结果不得继续放行
    invalidateFlavorLexiconCache()
    // 卸载会连带清理各代理绑定（skills-manager.uninstallSkillLocked）：必须广播，否则
    // 其它已打开窗口仍展示已卸载技能，直到切换代理或重开窗口
    windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
    return { success: true }
  })

  // 保存代理 → 技能绑定；general 不可配置，写入时忽略
  ipcMain.handle(C().ipcChannels.SKILL_BINDINGS_SAVE, async (event, data) => {
    requireKnownRenderer(event)
    const agentDir = await requireInkmindDir()
    // requireRecord 拒绝数组形态：非空数组的 entries 键为索引、会被下方 requireAgentId 全数拒绝，空数组则以空迭代静默清空绑定；
    // 空对象 {} 为全量覆盖语义下合法的「全部解绑」载荷（渲染端用户全部解绑时发送），必须放行
    const input = requireRecord(data, '技能绑定参数无效')
    const bindings = requireRecord(input.bindings, '技能绑定参数无效')
    // 停用态单点推导复用：面板提交时剔除当前不可用的技能（用户停用后残留的绑定一并收口）
    const states = await resolveSkillEnableStates(agentDir)
    const unavailable = new Set([...states].filter(([, state]) => !state.enabled).map(([id]) => id))
    const next: Record<string, string[]> = {}
    for (const [agentId, skillIds] of Object.entries(bindings)) {
      if (isGeneralAgentId(agentId)) continue
      requireAgentId(agentId, '技能绑定格式无效')
      // 单代理条数上限取 validation.maxSkillIds：绑定经 persistSkillBindings
      // 原样落盘、每次配置读取全量解析（normalizeStringArrayMap 不裁剪条数），无界条目会持续膨胀
      if (!Array.isArray(skillIds) || skillIds.length > C().validation.maxSkillIds) throw new Error('技能绑定格式无效')
      // 存入前统一 trim：校验用 trim 值，存储也必须用 trim 值，否则带空格的绑定静默失效
      next[agentId] = [...new Set(skillIds.map(id => requireSkillId(id)))]
        // 已停用与缺凭据的技能不进绑定：绑定只是「已启用技能里挑哪些给这个代理」，
        // 让不可用技能出现在下拉里会让用户以为它能用（运行时不发布）
        .filter(id => !unavailable.has(id))
    }
    await saveSkillBindings(agentDir, next)
    // 保存成功即跨窗口广播（含发起窗口：重复加载幂等；留痕日志由 broadcastRendererConfigChanged 单点输出）
    windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
    return { success: true }
  })
}
