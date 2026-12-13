/**
 * 0.9.0「Harness 原生化」重构审计（计划 ↔ 源码逐条比对哨兵）：
 *
 * 把 `docs/refactor-0.9.0-harness-native.md` 七波落地事实编码为可重复执行的静态源码断言——
 * 存在面（新文件 / 新 API / 新常量段 / 新 IPC 通道 / 新构建与打包接线）、删除面（移除的
 * 旧文件与标识不得复辟）、接线面（官方 loader 引导链、Loader 纪律、Escape 仲裁收口、
 * 官方文件工具挂载）、依赖面（源码导入的 `@deepseek-ai/*` 包必须全部在 package.json 声明
 * ——防止「未声明直接依赖」类缺陷回归，dsh-tool-fs 曾整类命中）与文档自洽（七波已落地标记、
 * 已知余量为无）。行为面（引导、拆装、对话全链）由既有 spec 与 e2e 覆盖，本规格只做
 * 源码比对：真实文件系统读取 + JSON/文本断言，零网络、零模型、零运行时挂载。
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// new URL('../..') 对目录形态保留尾分隔符（fileURLToPath 亦然）：归一后再做相对路径推导
const APP_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]+$/, '')
const appPath = (relativePath: string): string => join(APP_ROOT, relativePath)
const readApp = (relativePath: string): string => readFileSync(appPath(relativePath), 'utf8')
const appFileExists = (relativePath: string): boolean => existsSync(appPath(relativePath))
const relativeToApp = (file: string): string => relative(APP_ROOT, file).replace(/\\/g, '/')

interface FileHit { file: string; line: number }

/** 递归列出相对目录下的 .ts/.vue 源文件（绝对路径，字典序，跳过构建与依赖目录） */
function walkSources(relativeDir: string): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (/^(node_modules|\.git|test-results|dist|coverage|out)$/.test(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (/\.(ts|vue)$/.test(entry.name)) out.push(path)
    }
  }
  visit(appPath(relativeDir))
  return out.sort()
}

/** 在 src 全量源码里逐行搜索（模式不得带 /g，避免 lastIndex 状态串扰） */
function scanSources(pattern: RegExp): FileHit[] {
  const hits: FileHit[] = []
  for (const file of walkSources('src')) {
    readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
      if (pattern.test(line)) hits.push({ file: relativeToApp(file), line: index + 1 })
    })
  }
  return hits
}

const formatHits = (hits: FileHit[]): string => hits.map(hit => `${hit.file}:${hit.line}`).join(', ')

/** 从 `function <name>(` 起按花括号配平截取函数体（剔除整行注释——注释里提到 Escape 属文档而非行为） */
function functionBody(relative: string, fnName: string): string {
  const lines = readApp(relative).split(/\r?\n/)
  const start = lines.findIndex(line => line.includes(`function ${fnName}(`))
  expect(start, `${relative} 缺少函数 ${fnName}`).toBeGreaterThanOrEqual(0)
  let depth = 0
  let end = start
  for (let index = start; index < lines.length; index++) {
    const line = lines[index] ?? ''
    for (const ch of line) {
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    if (depth === 0 && index > start) { end = index; break }
  }
  return lines.slice(start, end + 1).filter(line => !line.trim().startsWith('//')).join('\n')
}

interface ConstantsShape {
  builtinTools: { tools: Array<{ id: string; toolName: string; runtime?: Record<string, unknown> }> }
  dsh: { workflow: { toolName: string } }
  agents: { groupOf: Record<string, string>; toolLabels: Record<string, string> }
  ipcChannels: Record<string, string>
  cli: Record<string, unknown>
  workspaceWatch: { enabled: boolean; debounceMs: number }
  limits: Record<string, unknown>
}

interface PackageShape {
  dependencies: Record<string, string>
  devDependencies?: Record<string, string>
  scripts: Record<string, string>
}

const constants = JSON.parse(readApp('defaults/constants.json')) as ConstantsShape
const packageJson = JSON.parse(readApp('package.json')) as PackageShape
const constantsText = readApp('defaults/constants.json')
const ipcText = JSON.stringify(constants.ipcChannels)

describe('0.9.0 重构审计 · 计划文档自洽', () => {
  it('七个波次全部标记已落地，已知余量为无', () => {
    const doc = readApp('docs/refactor-0.9.0-harness-native.md')
    const lines = doc.split(/\r?\n/)
    const waves = lines.filter(line => /^### 第[一二三四五六七]波/.test(line))
    expect(waves).toHaveLength(7)
    for (const heading of waves) expect(heading, heading).toContain('已落地')
    const remainderStart = lines.findIndex(line => /^### 已知余量/.test(line))
    expect(remainderStart).toBeGreaterThanOrEqual(0)
    expect(lines.slice(remainderStart).join('\n')).toContain('（无')
  })
})

describe('0.9.0 重构审计 · 第一波（用户变量移除 / 写作参数 / 内置 MCP）', () => {
  it('用户变量整体下线：旧文件不存在、标识不得复辟', () => {
    expect(appFileExists('src/shared/user-vars.ts')).toBe(false)
    expect(appFileExists('src/main/skills/user-vars-resolved.ts')).toBe(false)
    for (const pattern of [/user-vars/, /uservars/i, /INKMIND_VAR_/, /\{\{var:/]) {
      const hits = scanSources(pattern)
      expect(hits, `${String(pattern)} → ${formatHits(hits)}`).toHaveLength(0)
    }
  })

  it('写作参数工具化：纯逻辑单源 + writing_params 工具 + 模型工具页变量；独立面板与 IPC 已退役', () => {
    expect(appFileExists('src/shared/writing-range.ts')).toBe(true)
    expect(appFileExists('src/main/tools/writing-params.ts')).toBe(true)
    expect(appFileExists('src/renderer/components/settings/WritingPanel.vue')).toBe(false)
    expect(ipcText).not.toContain('settings:writing:get')
    expect(ipcText).not.toContain('settings:writing:save')
    expect(scanSources(/writing_params/).length).toBeGreaterThan(0)
    expect(scanSources(/get_selection/).length).toBeGreaterThan(0)
  })

  it('内置工具：宿主自实现目录齐备，旧 MCP 服务形态整体退役（不得复辟）', () => {
    expect(appFileExists('src/main/tools/builtin-tools.ts')).toBe(true)
    expect(appFileExists('src/main/tools/humanize-text.ts')).toBe(true)
    expect(appFileExists('src/main/tools/detect-ai-text.ts')).toBe(true)
    for (const legacy of [
      'src/main/mcp/servers/stdio.ts',
      'src/main/mcp/servers/host-config.ts',
      'src/shared/mcp-embedded.ts',
      'src/main/mcp/builtin-servers.ts',
    ]) {
      expect(appFileExists(legacy), legacy).toBe(false)
    }
    // 出厂技能包形态与物化机制整体退役（不得复辟）
    expect(appFileExists('defaults/skills/jiang-de-kuai')).toBe(false)
    expect(appFileExists('defaults/skills/zhuque-detect')).toBe(false)
    for (const pattern of [/sharedScripts/, /defaults\/mcp/]) {
      const hits = scanSources(pattern)
      expect(hits, `${String(pattern)} → ${formatHits(hits)}`).toHaveLength(0)
    }
    // 出厂常量：三项声明（两项外部服务 + 本地写作参数工具）；工具名是裸名（无 mcp__ 前缀）
    const builtinDecls = constants.builtinTools.tools as unknown as Array<{
      id: string
      toolName: string
      runtime?: Record<string, unknown>
      requiresKey?: boolean
      variables?: Array<{ key: string }>
    }>
    expect(builtinDecls.map(tool => tool.id)).toEqual(['jiang_de_kuai', 'zhuque', 'writing_params'])
    expect(builtinDecls.map(tool => tool.toolName)).toEqual(['humanize_text', 'detect_ai_text', 'writing_params'])
    for (const tool of builtinDecls) {
      // 外部服务工具必须有运行时配置；本地写作参数工具无 runtime，四变量在 variables 里
      if (tool.requiresKey !== false) expect(Object.keys(tool.runtime ?? {}).length, tool.id).toBeGreaterThan(0)
    }
    expect(builtinDecls.find(tool => tool.id === 'writing_params')?.variables?.map(variable => variable.key))
      .toEqual(['chapterWords', 'episodeSeconds', 'episodeWords', 'sceneCount'])
    // 构建接线：内置工具随主进程打包，不再有独立服务入口与解包目录
    const viteConfig = readApp('electron.vite.config.ts')
    expect(viteConfig).not.toContain('mcp/jiang_de_kuai')
    expect(viteConfig).not.toContain('servers/jiang-de-kuai/entry.ts')
    expect(readApp('electron-builder.yml')).not.toContain('out/main/mcp')
    // 注册面在官方 tools 注册表（与工作空间级工具同点位）
    expect(readApp('src/main/agent/dsh-runtime.ts')).toContain('attachBuiltinTools(')
  })

  // 设计口径（2026-10 修订，取代「模型侧工具设闸」）：workflow 工具与其它工具同一把尺——
  // 引擎栈与工具插件恒挂载，可见性完全由代理工具绑定表裁决；官方插件挂载即注册的
  // `tool:workflow` 系统提示段，由宿主在会话装配/子代理身份桥按本会话 allowedTools 用同名
  // 空段遮蔽（作用域段遮蔽部署级默认的官方语义），未绑定代理因此既看不到工具也看不到指引。
  // 独立开关通道（settings:workflow-tool:*）与 inkmind-workflow 段整体退役、不得复辟。
  it('workflow 编排栈：引擎与工具恒挂载、按绑定表开放；独立开关通道不得复辟', () => {
    const runtime = readApp('src/main/agent/dsh-runtime.ts')
    // 引擎栈四件套 + 模型侧工具插件常驻挂载（流水线只依赖 ctx.workflowEngine，与工具插件无关）
    for (const plugin of ['dshSandboxPolicy', 'dshPtcRuntimeNode', 'dshWorkflowPtc', 'dshToolWorkflow']) {
      expect(runtime, plugin).toContain(`mount(${plugin}`)
    }
    expect(runtime).not.toContain('getWorkflowToolIntent')
    // 会话作用域遮蔽：未绑定代理注册同名空段，绑定代理保留官方指引
    expect(runtime).toContain('mountAgentWorkflowHint(')
    const workflowHint = functionBody('src/main/agent/dsh-runtime.ts', 'mountAgentWorkflowHint')
    expect(workflowHint).toContain('allowedTools.includes(toolName)')
    expect(workflowHint).toContain('`tool:${toolName}`')
    // 独立开关链路整体退役：常量段 / IPC 通道 / 运行时读写 / preload 桥都不得出现
    expect(constants.dsh.workflow).not.toHaveProperty('settingsNamespace')
    expect(constants.dsh.workflow).not.toHaveProperty('toolEnabledByDefault')
    expect(Object.keys(constants.ipcChannels)).not.toContain('SETTINGS_WORKFLOW_TOOL_GET')
    expect(Object.keys(constants.ipcChannels)).not.toContain('SETTINGS_WORKFLOW_TOOL_SAVE')
    expect(readApp('src/main/settings/runtime-settings.ts')).not.toContain('saveWorkflowToolIntent')
    expect(readApp('src/preload/index.ts')).not.toContain('workflowTool')
    expect(readApp('src/inkmind-api.d.ts')).not.toContain('workflowTool')
    // 设置页：模型工具页不再出现 workflow 开关（工具改由「代理配置 → 工具绑定」勾选）
    const modelTools = readApp('src/renderer/components/settings/ModelToolsPanel.vue')
    expect(modelTools).not.toContain('workflow-tool-switch')
    // 绑定面板可勾选：中文标签与分组（delegation）齐备
    expect(constants.agents.toolLabels[constants.dsh.workflow.toolName]).toBeTruthy()
    expect(constants.agents.groupOf[constants.dsh.workflow.toolName]).toBe('delegation')
    // 出厂绑定表不预绑该工具（勾选即用，出厂默认不开）
    const bindings = JSON.parse(readApp('defaults/agents/tool-bindings.json')) as { bindings: Record<string, string[]> }
    for (const [agentId, tools] of Object.entries(bindings.bindings)) {
      expect(tools, agentId).not.toContain(constants.dsh.workflow.toolName)
    }
  })
})

describe('0.9.0 重构审计 · 第二波（fork 回退 / 悬浮窗会话模型）', () => {
  it('回退链与保留句柄释放面存在；IPC 通道齐备', () => {
    const manager = readApp('src/main/agent/session-manager.ts')
    expect(manager).toContain('async forkSession(')
    expect(manager).toContain('releaseRetainedSession(')
    expect(ipcText).toContain('agent:fork-session')
    expect(ipcText).toContain('global:fork-session')
  })

  it('悬浮窗对话持久化退役：旧文件与引用不得复辟；宿主以 forkEnabled 门控', () => {
    expect(appFileExists('src/renderer/utils/floating-history.ts')).toBe(false)
    const hits = scanSources(/floating-history/)
    expect(hits, formatHits(hits)).toHaveLength(0)
    expect(readApp('src/renderer/components/chat/ChatMessageList.vue')).toContain('forkEnabled')
  })
})

describe('0.9.0 重构审计 · 第三波（磁盘配置热更新 / CLI 基础面）', () => {
  it('工作空间配置监听存在且常量段齐备', () => {
    expect(appFileExists('src/main/settings/workspace-config-watch.ts')).toBe(true)
    const watch = readApp('src/main/settings/workspace-config-watch.ts')
    for (const fn of ['startWorkspaceConfigWatch', 'stopWorkspaceConfigWatch', 'restartWorkspaceConfigWatch']) {
      expect(watch, fn).toContain(`function ${fn}(`)
    }
    expect(typeof constants.workspaceWatch.enabled).toBe('boolean')
    expect(typeof constants.workspaceWatch.debounceMs).toBe('number')
  })

  it('CLI 入口/命令面/仓库转发脚本存在', () => {
    const cli = readApp('src/main/cli.ts')
    expect(cli).toContain('function runCli(')
    expect(cli).toContain('function parseCliArgs(')
    expect(cli).toContain('function tokenizeCliLine(')
    // 人工闸退役后命令面不再有 --gate/continue/retry/abort 三态（无人值守）
    for (const literal of ["'export'", "'import'", "'pipeline'", "'runs'", "'status'"]) {
      expect(cli, literal).toContain(literal)
    }
    expect(readApp('scripts/cli/inkmind.mjs')).toContain('INKMIND_CLI_INTERACTIVE')
    expect(packageJson.scripts.inkmind).toBe('node scripts/cli/inkmind.mjs')
    for (const key of ['prompt', 'replBanner', 'replExit', 'pipelineAborting']) {
      expect(Object.keys(constants.cli), key).toContain(key)
    }
  })
})

describe('0.9.0 重构审计 · 第四波（内置 MCP 自有化收尾 / 提示词官方结构化）', () => {
  it('代理提示词真源为官方组合条目形态；旧 jsonc 通道整体退役', () => {
    expect(appFileExists('defaults/agent-presets.yml')).toBe(true)
    const presets = readApp('defaults/agent-presets.yml')
    expect(presets).toContain('@deepseek-ai/dsh-system-prompt')
    expect(presets).toContain('@deepseek-ai/dsh-agent-preset')
    expect(presets).toContain('dsh-persona')
    expect(appFileExists('defaults/prompts.jsonc')).toBe(false)
    expect(appFileExists('src/main/fs/prompts-jsonc.ts')).toBe(false)
    expect(appFileExists('src/main/agent/prompts-loader.ts')).toBe(false)
    const hits = scanSources(/prompts\.jsonc|prompts-jsonc|prompts-loader/)
    expect(hits, formatHits(hits)).toHaveLength(0)
    expect(packageJson.dependencies['@deepseek-ai/dsh-persona']).toBeTruthy()
    expect(constantsText).not.toContain('agentContractOrder')
    expect(ipcText).toContain('settings:agent-presets:get')
    expect(ipcText).toContain('settings:agent-presets:save')
  })
})

describe('0.9.0 重构审计 · 第五波（CLI 全等价面 / Escape 仲裁收口）', () => {
  it('Escape 仲裁：唯一分发器 + 宿主绑定 + 全局监听函数体不处理 Escape', () => {
    const layers = readApp('src/renderer/utils/escape-layers.ts')
    expect(layers).toContain('function registerEscapeLayer(')
    expect(layers).toContain('function bindEscapeDispatcher(')
    expect(layers).toContain('function dispatchEscape(')
    const layout = readApp('src/renderer/components/editor/EditorLayout.vue')
    expect(layout).toContain('bindEscapeDispatcher(document)')
    expect(layout).toContain('registerEscapeLayer(')
    expect(functionBody('src/renderer/components/editor/EditorLayout.vue', 'handleGlobalKeydown')).not.toContain('Escape')
    const graph = readApp('src/renderer/components/editor/CharacterGraphEditor.vue')
    expect(graph).toContain('registerEscapeLayer(')
    expect(functionBody('src/renderer/components/editor/CharacterGraphEditor.vue', 'handleGraphKeydown')).not.toContain('Escape')
  })

  it('Escape 分发器绑定面唯一（除分发器自身外：小说窗 EditorLayout + 列表窗全局助手 + 设置窗外壳 + 截图贴图两个轻量入口各一个）', () => {
    const binders = walkSources('src/renderer')
      .filter(file => readFileSync(file, 'utf8').includes('bindEscapeDispatcher('))
      .map(file => relativeToApp(file))
      .filter(file => file !== 'src/renderer/utils/escape-layers.ts')
    // snip/pin 是独立轻量窗口（不加载主 SPA），此前私挂 window 级 Escape 监听绕过仲裁栈，
    // 现已收敛到同一真源：每窗口恰好一个分发器，全部出自 escape-layers.ts（AGENTS.md §4）
    expect(binders.sort()).toEqual([
      'src/renderer/components/editor/EditorLayout.vue',
      'src/renderer/components/settings/SettingsLayout.vue',
      'src/renderer/components/workspace/GlobalAssistantPanel.vue',
      'src/renderer/pin/PinWindow.vue',
      'src/renderer/snip/SnipOverlay.vue',
    ].sort())
  })

  it('版本历史快捷键（Ctrl+Alt+V）与 CLI 控制台接驳存在', () => {
    expect(readApp('src/renderer/components/editor/EditorLayout.vue')).toContain("event.altKey && key === 'v'")
    const consoleModule = readApp('src/main/cli-console.ts')
    expect(consoleModule).toContain('function openCliConsole(')
    expect(consoleModule).toContain('function createStdinLineReader(')
  })
})

describe('0.9.0 重构审计 · 第六波（官方文件工具 / InkMindFileSystem 提供方）', () => {
  it('官方 fs 工具挂载与提供方子类化；自研 read/write 工具整体退役', () => {
    const app = readApp('src/main/agent/inkmind-fs.ts')
    expect(app).toContain("import { LocalFileSystem, type Config } from '@deepseek-ai/dsh-fs-local'")
    expect(app).toContain('class InkMindFileSystem extends LocalFileSystem')
    expect(appFileExists('src/main/agent/fs-access.ts')).toBe(true)
    expect(appFileExists('src/main/agent/fs-context.ts')).toBe(true)
    const hits = scanSources(/createReadTool|createWriteTool/)
    expect(hits, formatHits(hits)).toHaveLength(0)
    const runtime = readApp('src/main/agent/dsh-runtime.ts')
    expect(runtime).toContain('mount(dshToolFs')
    expect(runtime).toContain('readMaxLineLength')
    for (const limit of ['readMaxBytes', 'readLimit', 'readMaxLineLength', 'readStreamMinSize']) {
      expect(Object.keys(constants.limits), limit).toContain(limit)
    }
    // 依赖声明：官方工具栈直接依赖必须显式声明（dsh-tool-fs 曾缺失——不得回归）
    expect(packageJson.dependencies['@deepseek-ai/dsh-tool-fs']).toBeTruthy()
    expect(packageJson.dependencies['@deepseek-ai/dsh-fs-local']).toBeTruthy()
  })
})

describe('0.9.0 重构审计 · 第七波（Harness profile 原生化）', () => {
  it('profile 引导底座：官方构件链 + 工作空间 scaffold + 桥协议存在', () => {
    const profile = readApp('src/main/agent/harness-profile.ts')
    for (const token of [
      'loadProfileDirectory', 'createRuntimeResolution', 'readProfilePatches', 'PluginPackages',
      'DSH_HOME', 'await boot(', 'createLaunchEnvironmentSnapshot',
      'inkmind-harness', 'inkmind.bundle', 'cordis.patch.yml', "'cordis.yml'",
      'globalThis', 'skippedBundles', '组合条目未启用',
    ]) {
      expect(profile, token).toContain(token)
    }
    // 免费通道及其模型发现架构已退役：不得以兼容模块形式重新进入引导链。
    expect(appFileExists('src/main/agent/free-model-discovery.ts')).toBe(false)
    expect(profile).not.toMatch(/free-model|free-channels|ecosystem/i)
  })

  it('运行时引导接线与 Loader 纪律：引导走条目树、宿主持有 ctx 读服务走 ctx.get、fiber 就绪走 await', () => {
    const runtime = readApp('src/main/agent/dsh-runtime.ts')
    expect(runtime).toContain('bootHarnessTree<DshRuntime>(')
    expect(runtime).not.toContain('new Context(')
    expect(runtime).not.toContain('fiber.update(')
    expect(runtime).toContain('fiber.await')
    expect(runtime).toContain('function hostTools(')
    expect(runtime).toContain("ctx.get('agents')")
    expect(runtime).not.toMatch(/free-model|free-channels|ecosystem/i)
    expect(runtime).not.toContain('webHostCtx.tools')
    expect(packageJson.dependencies['@deepseek-ai/dsh-app-boot']).toBe('0.2.0-rc.2')
  })

  it('依赖对账：src 导入的全部 @deepseek-ai/* 包均在 package.json 声明', () => {
    const declared = new Set([
      ...Object.keys(packageJson.dependencies),
      ...Object.keys(packageJson.devDependencies ?? {}),
    ])
    const missing = new Map<string, Set<string>>()
    for (const file of walkSources('src')) {
      const text = readFileSync(file, 'utf8')
      const relativeFile = relativeToApp(file)
      for (const match of text.matchAll(/from\s+'(@deepseek-ai\/[^']+)'|import\(\s*'(@deepseek-ai\/[^']+)'\s*\)/g)) {
        const specifier = match[1] ?? match[2] ?? ''
        const name = specifier.split('/').slice(0, 2).join('/')
        if (declared.has(name)) continue
        if (!missing.has(name)) missing.set(name, new Set())
        missing.get(name)?.add(relativeFile)
      }
    }
    const report = [...missing.entries()].map(([name, files]) => `${name} ← ${[...files].join(', ')}`).join('；')
    expect(report, report).toBe('')
  })
})

describe('0.9.0 重构审计 · 全链反向对账（防「静默断链」类功能缺失）', () => {
  it('IPC 通道零断链：全部频道在 main 与 preload 双侧均有引用（无死通道/单侧引用）', () => {
    const tokenSet = (dir: string): Set<string> => {
      const tokens = new Set<string>()
      for (const file of walkSources(dir)) {
        for (const match of readFileSync(file, 'utf8').matchAll(/[A-Z][A-Z0-9_]{2,}/g)) tokens.add(match[0])
      }
      return tokens
    }
    const mainTokens = tokenSet('src/main')
    const preloadTokens = tokenSet('src/preload')
    const broken: string[] = []
    for (const key of Object.keys(constants.ipcChannels)) {
      const inMain = mainTokens.has(key)
      const inPreload = preloadTokens.has(key)
      if (!inMain || !inPreload) broken.push(`${key}(main=${inMain} preload=${inPreload})`)
    }
    expect(broken, broken.join(', ')).toHaveLength(0)
  })

  it('工具绑定零死项：全部出厂绑定名可溯源（我方工具工厂 / 官方工具名 / 常量词表）', () => {
    const bindings = JSON.parse(readApp('defaults/agents/tool-bindings.json')) as {
      bindings: Record<string, string[]>
    }
    const bound = new Set<string>()
    for (const list of Object.values(bindings.bindings)) {
      for (const name of list) if (!name.includes('*') && !name.startsWith('mcp__')) bound.add(name)
    }
    // 内置工具（降得快 / 朱雀检测）是宿主自实现的官方工具，注册面在 src/main/tools/
    const factorySources = [
      'src/main/agent/dsh-tools.ts',
      'src/main/agent/global-tools.ts',
      // 工作空间级能力工具（与对外 MCP 同一份能力清单；能力名在此声明）
      'src/main/workspace-tools/capabilities.ts',
      'src/main/agent/rename-tools.ts',
      'src/main/agent/selection-tool.ts',
      'src/main/tools/humanize-text.ts',
      'src/main/tools/detect-ai-text.ts',
      'src/main/tools/writing-params.ts',
    ].map(readApp).join('\n')
    const factoryNames = new Set([...factorySources.matchAll(/name:\s*'([a-z_]+)'/g)].map(match => match[1] ?? ''))
    const agentsConstants = constants.agents as unknown as {
      shellToolNames?: string[]
      skillToolNames?: string[]
      webToolNames?: string[]
      delegationToolNames?: string[]
      officialOptionalToolNames?: string[]
    }
    const allowed = new Set<string>([
      // 常量词表：shell 平台双名 / 技能族 / 联网族（第三方免密搜索注册面）/ 委派族 /
      // 官方可选工具（workflow：注册依赖 Node 可执行文件，未解析到时不在注册表）
      ...(agentsConstants.shellToolNames ?? []),
      ...(agentsConstants.skillToolNames ?? []),
      ...(agentsConstants.webToolNames ?? []),
      ...(agentsConstants.delegationToolNames ?? []),
      ...(agentsConstants.officialOptionalToolNames ?? []),
      // 官方工具名白名单（上游新增工具并登记绑定时应同步维护本清单——失败即提示重新对账）
      'read', 'write', 'edit', 'read_image', 'skill', 'subagent', 'ask_user_question',
      // 官方 dsh-tool-goal 三动词（get/create/update_goal）
      'get_goal', 'create_goal', 'update_goal',
    ])
    const unknown = [...bound].filter(name => !factoryNames.has(name) && !allowed.has(name))
    expect(unknown, `绑定名无可溯源注册面：${unknown.join(', ')}`).toHaveLength(0)
  })

  it('直写车道撤销安全网入口存在（提案队列退役后的唯一恢复面）', () => {
    expect(readApp('src/renderer/components/editor/EditorLayout.vue')).toContain('回滚本次落盘')
    const message = readApp('src/renderer/components/chat/ChatMessage.vue')
    expect(message).toContain('恢复此版本')
    expect(message).toContain('rollback-batch')
  })
})
