// 应用常量装载器（主进程引导第一步，任何消费方之前执行）。
// 取值来源与优先级：
// 1. 内置真源：应用捆绑 defaults/constants.json（出厂全量）；
// 2. 工作空间覆盖：.inkmind/constants.json（出厂种子复制；可整体或部分覆盖，逐键深合并）；
//    缺失/损坏/单键类型不符 → 该键回退内置值并留痕（删除工作空间副本 = 自动恢复出厂配置，
//    与技能/带默认值设置文件的加载语义一致）。治理词表（授权参数、IPC 频道、工具名词表）
//    例外，一律禁覆盖（见 LOADER_PROTECTED_PATHS）。工作空间侧的文件级缺失/损坏另由
//    workspace-repair 在启动时备份损坏原件并从捆绑恢复落盘，恢复后经 reloadAppConstants 生效。
// 渲染层/preload 不读盘：preload 经 GET_CONSTANTS_CHANNEL 同步取合并快照并经
// contextBridge 注入 window.inkmindConstants；shared/app-config.ts 的 C() 是唯一读取入口。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import { CONSTANTS_FILE, GET_CONSTANTS_CHANNEL, INKMIND_DIR } from '../shared/protocol.js'
import { setAppConstants } from '../shared/app-config.js'
import type { AppConstants, RegexSpec } from '../shared/app-constants.js'
import { resolveBundledDefaultsDir } from './fs/builtin-defaults.js'
import { getAppConfigPath } from './fs/workspace-init.js'
import { writeLog } from './logger.js'

let bundledCache: AppConstants | null = null
let mergedSnapshot: AppConstants | null = null

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isRegexSpec(value: unknown): value is RegexSpec {
  // 键集必须 ⊆ {pattern, flags}：纯标签映射（含名为「pattern」的标签键）
  // 不得误判为正则规格——误判会让只改标签的覆盖整子树回退内置、
  // 带 pattern 键的覆盖绕过逐键深合并、标签串被当正则编译（含元字符即启动失败）
  return isPlainObject(value) && typeof value.pattern === 'string'
    && (value.flags === undefined || typeof value.flags === 'string')
    && Object.keys(value).every(key => key === 'pattern' || key === 'flags')
}

/** 正则规格编译校验：可编译返回 null，否则返回中文原因（装载校验与覆盖层判定共用） */
function regexSpecCompileError(spec: RegexSpec): string | null {
  try {
    new RegExp(spec.pattern, spec.flags ?? '')
    return null
  } catch (err) {
    return `不是合法正则（${(err as Error).message}）`
  }
}

/** 正则源可编译校验：内置值损坏直接抛（安装完整性问题），覆盖值损坏由调用方回退内置 */
function assertCompilable(spec: RegexSpec, keyPath: string): void {
  const error = regexSpecCompileError(spec)
  if (error !== null) throw new Error(`常量 ${keyPath} ${error}`)
}

/** 装载期禁止覆盖的键（按合并后的完整键路径，安全锚点，与授权公钥同姿态留代码禁入可写配置）：
 *  - ipcChannels.*：决定 main 已注册的频道契约，放行覆盖会造成主进程与 renderer 频道分叉；
 *  - agents.webToolNames：联网工具族名清单，面板分组归类与联网检索技能的门控判定都按它分族，
 *    放行覆盖会让免密后端插件注入的工具落不进任何分组（面板不显示、检索技能判为未绑定）。
 *  - paths：工作空间配置与产物的物理落点；这些键被设置页、迁移、版本仓库与写盘围栏共用，
 *    放行覆盖会让「配置目录/正文目录」指向围栏之外（路径常量即契约，不是用户偏好）。
 *    dirNames 仍可覆盖（作者可改目录展示名），由写盘道自己的相对路径围栏兜底。
 *  工具面另有 globalAssistant.protectedConfigKeys 拦截，双层防御。
 *
 *  工具目录本身已无出厂词表（工具全集来自本次运行的注册表），故 agents.allTools 随该退役一并移除；
 *  逐代理增删工具的正规通道是工具绑定表（设置 → 代理配置 → 工具绑定），不是改词表。 */
const LOADER_PROTECTED_PATHS: ReadonlySet<string> = new Set([
  'ipcChannels',
  'agents.webToolNames',
  'paths',
  // 宿主硬规则段：旧工作空间的全量 constants 覆盖层不得把升级后的格式闸门/读取范围/产出指令
  // 固定在旧版本（这三段是权限与格式执法口径，不是用户偏好）。
  'agents.readPolicy',
  'writing.writingPolicyInstruction',
  'fileOutputInstructions',
  // 安全与运行边界段：工具面（update_app_settings）与覆盖层装载双重禁止改写。
  // 这些段控制网络监听/认证、权限模式与沙箱档位、审批/技能脚本/命令执行、资源上限与
  // 工具/技能词表；允许经模型可写配置覆盖会让一次工具调用关闭认证、放宽沙箱或改写工具面。
  'agents',
  'approval',
  'builtinTools',
  'dsh',
  'files',
  'imageGeneration',
  'limits',
  'mcp',
  'mcpServer',
  'modelGateway',
  'pipeline',
  'security',
  'shell',
  'websearch',
])

/**
 * 键路径是否触碰装载期安全锚点（前缀语义：命中自身或其更深层键）。
 *
 * 单一真源导出给工具面预检使用：`update_app_settings` 的建卡侧与执行侧都在落盘前
 * 按同一份清单拒绝，避免出现「确认卡建得出、落盘被静默回退、执行器仍回执成功」的
 * 误信路径（`globalAssistant.protectedConfigKeys` 只列顶级段，覆盖不到
 * `agents.webToolNames` 这类嵌套锚点，两层必须都查）。
 */
export function isLoaderProtectedConfigPath(keyPath: string): boolean {
  for (const protectedPath of LOADER_PROTECTED_PATHS) {
    if (keyPath === protectedPath || keyPath.startsWith(`${protectedPath}.`)) return true
  }
  return false
}

/** 覆盖层禁止出现的危险键（原型污染锚点，fail-closed：命中即拒并留痕，绝不静默合并）。
 *  计算键 ['__proto__'] 保证字面量创建自有属性而非触发原型 setter；消费仅经 Object.hasOwn */
const DANGEROUS_KEYS: Record<string, boolean> = { ['__proto__']: true, constructor: true, prototype: true }

/** 按完整键路径的覆盖值约束（形状真源层统一裁决，调用点不各自写兜底字面量）：
 *  - NON_EMPTY_ARRAY_PATHS：消费方按下标取值的退避表，空数组会让取值恒 undefined。
 *  覆盖值命中约束即整键回退内置并留痕（与其余形态不符同口径）。 */
const NON_EMPTY_ARRAY_PATHS: ReadonlySet<string> = new Set(['pipeline.networkRetryBackoffMs'])

/**
 * 覆盖值形态校验（mergeOverride 的落盘判定与全局助手 update_app_settings 的建卡预检共用同一实现）：
 * 以内置值为形状真源逐字段比对，返回首个不符的中文描述（null = 通过）。
 * - 正则规格：形态 + 编译校验（数组/对象内嵌的正则同样覆盖，杜绝「落盘回退、正则带病」）
 * - 对象：递归比对出现的内置键；requireAllFields=true 时要求内置字段全量在场（数组元素形态）
 * - 数组：整体替换语义，元素一律按内置首元素做完整形状比对
 * - 数字：非负有限数（负数/NaN/Infinity 在落盘侧一律被拒）
 * - 其余标量：类型一致
 * 未知键的处置两处刻意分流：落盘侧按忽略留痕（mergeOverride 递归逐键 warn）、工具预检按拒绝
 * （strictUnknownKeys）；判定逻辑本身同源，新增覆盖字段/规则只改本函数。
 */
export function overrideValueMismatch(
  baseValue: unknown,
  value: unknown,
  path: string,
  options: { requireAllFields?: boolean; strictUnknownKeys?: boolean } = {},
): string | null {
  if (value === null || value === undefined) return `${path}：不允许 null/缺失`
  if (isRegexSpec(baseValue)) {
    if (!isRegexSpec(value)) return `${path}：需要 { pattern, flags? } 形态`
    const compileError = regexSpecCompileError(value)
    return compileError === null ? null : `${path}：${compileError}`
  }
  if (isPlainObject(baseValue)) {
    if (!isPlainObject(value)) return `${path}：需要对象形态`
    for (const [key, child] of Object.entries(baseValue)) {
      if (Object.hasOwn(DANGEROUS_KEYS, key)) continue
      if (!Object.hasOwn(value, key)) {
        if (options.requireAllFields) return `${path}.${key}：缺少内置字段`
        continue
      }
      const inner = overrideValueMismatch(child, value[key], `${path}.${key}`, options)
      if (inner) return inner
    }
    if (options.strictUnknownKeys) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(baseValue, key) && !Object.hasOwn(DANGEROUS_KEYS, key)) return `${path}.${key}：内置配置无此键`
      }
    }
    return null
  }
  if (Array.isArray(baseValue)) {
    if (!Array.isArray(value)) return `${path}：需要数组形态`
    // 退避表类键：消费方按下标取值，空数组让取值恒 undefined（见 NON_EMPTY_ARRAY_PATHS）
    if (NON_EMPTY_ARRAY_PATHS.has(path) && value.length === 0) return `${path}：不允许空数组`
    const proto = baseValue.length > 0 ? baseValue[0] : undefined
    if (proto === undefined) return null
    for (let index = 0; index < value.length; index++) {
      // 数组元素必须满足完整形状（元素级替换没有深合并语义）
      const inner = overrideValueMismatch(proto, value[index], `${path}[${index}]`, {
        requireAllFields: true,
        strictUnknownKeys: options.strictUnknownKeys,
      })
      if (inner) return inner
    }
    return null
  }
  if (typeof value !== typeof baseValue) return `${path}：类型 ${typeof value} 与内置 ${typeof baseValue} 不符`
  if (typeof value === 'number' && (!Number.isFinite(value) || value < 0)) return `${path}：数值必须为非负有限数`
  return null
}

/**
 * 单键合并：对象键递归深合并（保留未覆盖的兄弟键）；其余值走共享形态判定，
 * 失败回退内置并留痕。数组整体替换、正则规格整体替换、标量与 null 内置值直接覆盖。
 */
function mergeOverrideValue(baseValue: unknown, overrideValue: unknown, path: string, warnings: string[]): unknown {
  // RegexSpec 是普通对象字面量：先于对象递归分支判定，否则会绕过整体替换与编译校验
  if (!isRegexSpec(baseValue) && isPlainObject(baseValue)) {
    if (!isPlainObject(overrideValue)) {
      warnings.push(`${path}：需要对象形态，已回退内置值`)
      return baseValue
    }
    return mergeOverride(baseValue, overrideValue, path, warnings)
  }
  const mismatch = overrideValueMismatch(baseValue, overrideValue, path)
  if (mismatch !== null) {
    warnings.push(`${mismatch}，已回退内置值`)
    return baseValue
  }
  if (isRegexSpec(baseValue)) return { ...(overrideValue as RegexSpec) }
  if (Array.isArray(baseValue)) return [...(overrideValue as unknown[])]
  return overrideValue
}

/**
 * 以内置值为形状真源逐键深合并覆盖值：
 * - 对象键递归合并；数组整体替换（元素类型须与内置首元素一致）；
 * - 标量类型不符 / 数字非负有限校验 / 内置无此键 / 正则编译失败 → 拒绝该键（warn 留痕），保留内置值。
 * 返回合并副本，不修改入参。
 */
function mergeOverride(base: Record<string, unknown>, override: Record<string, unknown>, keyPath: string, warnings: string[]): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, overrideValue] of Object.entries(override)) {
    const path = keyPath ? `${keyPath}.${key}` : key
    // fail-closed：危险键无论内置是否有同名键一律显式拒绝，绝不落入赋值路径
    if (Object.hasOwn(DANGEROUS_KEYS, key)) {
      warnings.push(`${path}：危险键禁止覆盖，已拒绝`)
      continue
    }
    if (!Object.hasOwn(base, key)) {
      warnings.push(`${path}：内置配置无此键，已忽略`)
      continue
    }
    // 安全锚点按完整键路径判定（前缀语义：整段子树一律拒绝；与 isLoaderProtectedConfigPath 同源）
    if (isLoaderProtectedConfigPath(path)) {
      warnings.push(`${path}：受保护配置禁止覆盖，已回退内置值`)
      continue
    }
    merged[key] = mergeOverrideValue(base[key], overrideValue, path, warnings)
  }
  return merged
}

/** 深度冻结：常量快照对全部消费方只读（渲染层经 contextBridge 天然克隆，主进程共享引用须防篡改） */
function deepFreeze<T>(value: T): T {
  if (isPlainObject(value) || Array.isArray(value)) {
    // 已冻结子树（内置快照被覆盖层共享的部分）无需重走：165KB 常量在引导期只解析一次，
    // 两次全树递归是白开销
    if (Object.isFrozen(value)) return value
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/** 逐 RegexSpec 走查编译校验（内置文件损坏在引导期显式失败，不带病运行） */
function validateBundled(value: Record<string, unknown>, keyPath: string): void {
  for (const [key, item] of Object.entries(value)) {
    const path = keyPath ? `${keyPath}.${key}` : key
    if (isRegexSpec(item)) assertCompilable(item, path)
    else if (isPlainObject(item)) validateBundled(item, path)
    else if (Array.isArray(item)) {
      item.forEach((element, index) => {
        if (isPlainObject(element)) validateBundled(element, `${path}[${index}]`)
      })
    }
  }
}

/** 同步读取工作空间根（userData/config.json）；未配置/损坏返回 null（此时仅内置值生效）。
 *  只有 ENOENT 才算「未配置」；权限/占用/损坏必须留痕，否则用户会看到覆盖层整体失效却无任何线索 */
function readWorkspaceRootSync(): string | null {
  const file = getAppConfigPath()
  let raw: string
  try {
    raw = readFileSync(file, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'main', `工作空间根配置读取失败（按未配置处理）: ${file}（${(err as Error).message}）`)
    }
    return null
  }
  try {
    const parsed = JSON.parse(raw) as { workspaceRoot?: unknown }
    return typeof parsed.workspaceRoot === 'string' && parsed.workspaceRoot ? parsed.workspaceRoot : null
  } catch (err) {
    writeLog('warn', 'main', `工作空间根配置损坏（按未配置处理）: ${file}（${(err as Error).message}）`)
    return null
  }
}

/** 出厂常量快照（已解析/校验/冻结）。workspace-repair 的覆盖层键收敛复用同一份缓存，
 *  避免启动期为了拿出厂键再次读盘并解析 180KB 常量文件。 */
export function getBundledConstantsSnapshot(): AppConstants {
  return readBundledSync()
}

function readBundledSync(): AppConstants {
  if (bundledCache) return bundledCache
  const file = join(resolveBundledDefaultsDir(), CONSTANTS_FILE)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8'))
  } catch (err) {
    throw new Error(`内置常量文件读取失败（${CONSTANTS_FILE}）：${(err as Error).message}`, { cause: err })
  }
  if (!isPlainObject(parsed)) throw new Error(`内置常量文件形态无效（须为 JSON 对象）：${file}`)
  validateBundled(parsed, '')
  bundledCache = deepFreeze(parsed as unknown as AppConstants)
  return bundledCache
}

function readWorkspaceOverrideSync(workspaceRoot: string | null): Record<string, unknown> | null {
  if (!workspaceRoot) return null
  const file = join(workspaceRoot, INKMIND_DIR, CONSTANTS_FILE)
  let raw: string
  try {
    raw = readFileSync(file, 'utf-8')
  } catch (err) {
    // 缺失是常态（未种子/用户删除 = 恢复出厂），不告警；其它读取失败必须留痕
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'main', `工作空间常量覆盖文件读取失败（回退内置配置）: ${file}（${(err as Error).message}）`)
    }
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) throw new Error('需要 JSON 对象')
    return parsed
  } catch (err) {
    writeLog('warn', 'main', `工作空间常量覆盖文件损坏，整体回退内置配置: ${file}（${(err as Error).message}）`)
    return null
  }
}

/** 合并内置 + 工作空间覆盖并填充全局持有者；返回合并快照（preload 同步 IPC 消费同一对象） */
export function loadAppConstants(): AppConstants {
  const bundled = readBundledSync()
  const workspaceRoot = readWorkspaceRootSync()
  const override = readWorkspaceOverrideSync(workspaceRoot)
  const warnings: string[] = []
  const merged = override
    ? mergeOverride(bundled as unknown as Record<string, unknown>, override, '', warnings) as unknown as AppConstants
    : bundled
  for (const warning of warnings) {
    writeLog('warn', 'main', `工作空间常量覆盖被拒绝（回退内置值）：${warning}`)
  }
  mergedSnapshot = deepFreeze(merged)
  setAppConstants(mergedSnapshot)
  writeLog('info', 'main', `应用常量已装载（来源：内置 ${override ? '+ 工作空间覆盖' : '，无工作空间覆盖'}，覆盖告警 ${warnings.length} 条）`)
  return mergedSnapshot
}

/**
 * 引导入口：装载常量并注册 preload 同步取数通道。
 * 必须在任何窗口创建前调用（preload 脚本启动即 sendSync，通道未注册会永久阻塞渲染进程）。
 */
export function initAppConfig(): void {
  loadAppConstants()
  ipcMain.removeAllListeners(GET_CONSTANTS_CHANNEL)
  ipcMain.on(GET_CONSTANTS_CHANNEL, event => {
    // sendSync 同步应答：mergedSnapshot 恒非空——本 handler 仅在上一行 loadAppConstants() 成功
    //（赋值 mergedSnapshot）后注册，且模块内无任何路径将其重置为 null；读取实时值以反映
    // reloadAppConstants（工作空间迁移）后的最新快照
    event.returnValue = mergedSnapshot
  })
}

/** 工作空间切换/迁移后重载覆盖层（新建窗口自动取到新快照；已开窗口沿迁移流程重建） */
export function reloadAppConstants(): AppConstants {
  return loadAppConstants()
}
