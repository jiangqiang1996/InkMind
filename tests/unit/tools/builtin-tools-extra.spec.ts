// 内置工具（降得快 / 朱雀检测）补充单测：注册生命周期、密钥读写、运行时配置守卫与失败面。
//
// 与 builtin-tools.spec.ts 的分工：那份覆盖工具行为主干；本份补齐
//   - builtin-tools 的 attach/sync/dispose 与设置热重载、密钥加解密与解密失败降级；
//   - humanize / detect 的边界分支（超长单段硬切、合法 level/type、输出超限、异常响应形态）；
//   - runtime-config 的六个守卫各自的中文拒绝面。
// 网络面一律 fetch 桩；文件面用临时工作空间；electron 用最小 mock（safeStorage 可加解密）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { C, setAppConstants } from '../../../src/shared/app-config.js'

const state = vi.hoisted(() => ({ root: '' as string | null, failEncrypt: false, workspaceSkip: 0, workspaceFail: false }))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getAppPath: () => process.cwd(), getVersion: () => '0.0.0', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`ENC:${value}`, 'utf-8'),
    decryptString: (buffer: Buffer) => {
      const text = buffer.toString('utf-8')
      if (!text.startsWith('ENC:')) throw new Error('bad ciphertext')
      return text.slice(4)
    },
  },
}))
vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: vi.fn(async () => {
    if (state.workspaceFail) {
      // 故障注入：先放行 N 次（调用方自己的读盘路径），随后一次读取抛错
      if (state.workspaceSkip > 0) state.workspaceSkip -= 1
      else {
        state.workspaceFail = false
        throw new Error('工作空间读取故障')
      }
    }
    return state.root
  }),
  getAppConfigPath: vi.fn(() => `${state.root ?? ''}/.inkmind/app.json`),
}))
vi.mock('../../../src/main/logger.js', () => ({
  writeLog: vi.fn(),
  describeError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

const {
  attachBuiltinTools,
  disposeBuiltinTools,
  registeredBuiltinToolNames,
  builtinToolKeyConfigured,
  builtinToolStatuses,
  builtinToolDef,
  saveBuiltinToolKey,
  saveBuiltinToolVariables,
} = await import('../../../src/main/tools/builtin-tools.js')
const { writeLog } = await import('../../../src/main/logger.js')
const { saveBuiltinToolIntent } = await import('../../../src/main/settings/runtime-settings.js')
const { chunkHumanizeText: chunkHumanize, createHumanizeTextTool, normalizeHumanizeArgs, readHumanizeRuntimeConfig } =
  await import('../../../src/main/tools/humanize-text.js')
const { createDetectAiTextTool, readDetectRuntimeConfig, chunkDetectText: chunkDetect } =
  await import('../../../src/main/tools/detect-ai-text.js')
const {
  requireConfigString,
  requirePositiveInt,
  requireNumber,
  requireObject,
  requireConfigStringArray,
  requireStringMap,
} = await import('../../../src/main/tools/runtime-config.js')

const allConstants = structuredClone(C())
const factoryConstants = structuredClone(allConstants)
// 本套件只覆盖「开关 × 密钥」型外部服务工具的生命周期；本地常驻 writing_params 另有
// 状态/变量用例（builtin-tools.spec.ts + settings IPC 套件），这里移除以保持故障注入断言单义。
factoryConstants.builtinTools.tools = factoryConstants.builtinTools.tools.filter(tool => tool.id !== 'writing_params')

let root = ''
let lastRegistered: string[] = []
let disposeCalls = 0
/** 假注册表：register 返回 disposer；failing 的注册直接抛错（覆盖注册失败隔离分支），
 *  throwOnDispose 的 disposer 抛错（覆盖注销/收口失败只留痕的分支） */
function makeRegistry(failing: Set<string> = new Set(), throwOnDispose: Set<string> = new Set()) {
  return {
    register(definition: { name: string }) {
      if (failing.has(definition.name)) throw new Error(`register 拒绝：${definition.name}`)
      lastRegistered.push(definition.name)
      return () => {
        disposeCalls += 1
        lastRegistered = lastRegistered.filter(name => name !== definition.name)
        if (throwOnDispose.has(definition.name)) throw new Error(`disposer 抛错：${definition.name}`)
      }
    },
  }
}

function asTool(value: unknown): {
  execute: (args: unknown, exec?: unknown) => Promise<unknown>
  output: { render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
} {
  return value as never
}

function stubFetchJson(payload: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 })))
}

function stubFetchRaw(body: string, status = 200): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })))
}

/** 覆盖某内置工具的运行时配置（真源仍是 constants；用例内只改需要的键） */
function patchRuntime(id: string, patch: Record<string, unknown>): void {
  const next = structuredClone(factoryConstants)
  const tool = next.builtinTools.tools.find(item => item.id === id)
  if (!tool) throw new Error(`缺少内置工具声明：${id}`)
  Object.assign(tool.runtime, patch)
  setAppConstants(next)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-tools-extra-'))
  await mkdir(join(root, '.inkmind'), { recursive: true })
  state.root = root
  lastRegistered = []
  disposeCalls = 0
  state.workspaceSkip = 0
  state.workspaceFail = false
  vi.clearAllMocks()
  setAppConstants(structuredClone(factoryConstants))
})

afterEach(async () => {
  disposeBuiltinTools()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setAppConstants(structuredClone(factoryConstants))
  state.root = ''
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

describe('runtime-config 守卫', () => {
  it('守卫各给中文原因（含非原始值 detail 与空数组）', () => {
    expect(() => requireConfigString({}, 'endpoint', '降得快')).toThrow('降得快 配置 endpoint 缺失或不是非空字符串：undefined')
    expect(() => requirePositiveInt({ chunkMaxChars: 0 }, 'chunkMaxChars', '降得快')).toThrow('不是正整数')
    expect(() => requireNumber({ ratio: 'abc' }, 'ratio', '朱雀')).toThrow('不是数字')
    expect(() => requireObject({ thresholds: [] }, 'thresholds', '朱雀')).toThrow('缺失或不是对象：object')
    expect(() => requireConfigStringArray({ textTypes: [] }, 'textTypes', '降得快')).toThrow('缺失或不是非空字符串数组：object')
    expect(() => requireStringMap({ verdicts: { 0: 1 } }, 'verdicts', '朱雀')).toThrow('verdicts.0 不是字符串')
    expect(requireStringMap({ verdicts: { 0: '人工' } }, 'verdicts', '朱雀')).toEqual({ 0: '人工' })
  })
})

describe('内置工具注册生命周期', () => {
  it('无密钥不注册；配好密钥与开关后注册；dispose 后全部下线', async () => {
    await attachBuiltinTools(makeRegistry() as never)
    expect(registeredBuiltinToolNames()).toEqual([])

    const statuses0 = await builtinToolStatuses()
    expect(statuses0.every(status => status.hasKey === false)).toBe(true)

    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-live')
    expect(await builtinToolKeyConfigured(join(root, '.inkmind'), 'zhuque')).toBe(true)
    // 开关段重写触发热重载（attach 时已订阅）
    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(registeredBuiltinToolNames()).toContain('detect_ai_text'))

    await saveBuiltinToolIntent('zhuque', false)
    await vi.waitFor(() => expect(registeredBuiltinToolNames()).toEqual([]))

    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(registeredBuiltinToolNames()).toContain('detect_ai_text'))
    disposeBuiltinTools()
    expect(registeredBuiltinToolNames()).toEqual([])
    expect(lastRegistered).toEqual([])
    expect(disposeCalls).toBeGreaterThan(0)
  })

  it('注册抛错只留痕不下线其它工具（坏工具不废整栈）', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    await saveBuiltinToolKey(join(root, '.inkmind'), 'jiang_de_kuai', 'sk-b')
    const registry = makeRegistry(new Set(['detect_ai_text']))
    await attachBuiltinTools(registry as never)
    expect(registeredBuiltinToolNames()).toEqual(['humanize_text'])
    expect(lastRegistered).toEqual(['humanize_text'])
  })

  it('密钥清除后工具注销；工作空间切换后旧钥匙串不再生效（全部下线）', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    await saveBuiltinToolIntent('zhuque', true)
    await attachBuiltinTools(makeRegistry() as never)
    expect(registeredBuiltinToolNames()).toContain('detect_ai_text')

    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', '')
    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(registeredBuiltinToolNames()).toEqual([]))

    // 工作空间切换到另一个目录：新目录没有钥匙串条目 → 同步一次即全部下线
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(registeredBuiltinToolNames()).toContain('detect_ai_text'))
    const other = await mkdtemp(join(tmpdir(), 'inkmind-tools-other-'))
    await mkdir(join(other, '.inkmind'), { recursive: true })
    state.root = other
    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(registeredBuiltinToolNames()).toEqual([]), 10_000)
    expect((await builtinToolStatuses()).every(status => status.hasKey === false)).toBe(true)
    await rm(other, { recursive: true, force: true }).catch(() => undefined)
    state.root = root
  })

  it('未知 id 的密钥写入被拒；解密失败的密钥按未配置处理（不打印明文）', async () => {
    await expect(saveBuiltinToolKey(join(root, '.inkmind'), 'no-such-tool', 'sk')).rejects.toThrow('未知的内置工具')
    expect(builtinToolDef('no-such-tool')).toBeNull()

    // 手工写入不可解密密文：读取按未配置处理
    const authPath = join(root, '.inkmind', 'local', 'auth.json')
    await mkdir(join(root, '.inkmind', 'local'), { recursive: true })
    await writeFile(authPath, JSON.stringify({ [`${C().builtinTools.keyRefPrefix}zhuque`]: 'garbage' }), 'utf-8')
    expect(await builtinToolKeyConfigured(join(root, '.inkmind'), 'zhuque')).toBe(false)
  })

  it('attach 重复调用不泄漏订阅：旧订阅随重挂退订（幂等重挂只留一份注册）', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    await saveBuiltinToolIntent('zhuque', true)
    await attachBuiltinTools(makeRegistry() as never)
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    // 再次 attach（工作空间迁移路径）：旧订阅退订、注册面保持单份
    await attachBuiltinTools(makeRegistry() as never)
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    expect(lastRegistered).toEqual(['detect_ai_text'])
  })

  it('旧代附件句柄晚到 dispose 不拆新代注册；新 attach 先清旧代 live 条目再注册', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    await saveBuiltinToolIntent('zhuque', true)
    const first = await attachBuiltinTools(makeRegistry() as never)
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    // 新代接管：旧 live 条目必须被清掉并按新注册表重新注册（不得沿用旧 core 闭包）
    const second = await attachBuiltinTools(makeRegistry() as never)
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    expect(lastRegistered).toEqual(['detect_ai_text'])
    // 旧代句柄晚到：已被新代接管 → no-op，不得误拆新代工具
    first.dispose()
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    second.dispose()
    expect(registeredBuiltinToolNames()).toEqual([])
  })

  it('attach 同步失败：回滚本次附件并向上抛错，不留孤儿注册', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    state.workspaceFail = true
    state.workspaceSkip = 0
    await expect(attachBuiltinTools(makeRegistry() as never)).rejects.toThrow('工作空间读取故障')
    expect(registeredBuiltinToolNames()).toEqual([])
  })

  it('设置段损坏时按出厂缺省继续；工厂缺失跳过；注销失败保留所有权、下轮 sync 重试卸载', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    // 幽灵工具：常量里声明了但没有对应工厂（覆盖工厂缺失分支）
    const next = structuredClone(factoryConstants)
    next.builtinTools.tools.push({
      id: 'ghost_tool', toolName: 'ghost_tool', displayName: '幽灵', description: 'x',
      runtime: {}, keyLabel: 'k', keyPlaceholder: 'p',
    } as never)
    setAppConstants(next)
    await saveBuiltinToolKey(join(root, '.inkmind'), 'ghost_tool', 'sk-g')
    // settings.yaml 损坏：开关段读取抛错 → 走 catch 回退出厂缺省（defaultEnabled=true）
    await writeFile(join(root, '.inkmind', 'settings.yaml'), ':: 不是 YAML ::', 'utf-8')

    const throwOnDispose = new Set(['detect_ai_text'])
    await attachBuiltinTools(makeRegistry(new Set(), throwOnDispose) as never)
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    expect(writeLog).toHaveBeenCalledWith('warn', 'builtin-tools', expect.stringContaining('内置工具开关读取失败'))
    expect(writeLog).toHaveBeenCalledWith('error', 'builtin-tools', expect.stringContaining('builtin_tool_factory_missing'))

    // 直接摘除密钥条目（settings.yaml 损坏期间不能经设置写口）→ 同步一次触发注销 →
    // disposer 抛错：留痕且保留所有权条目（mcp-supervisor 同款姿态）——先删后卸的话，
    // 工具仍挂在官方注册表而所有权已丢，下一轮 sync 判空后会重复注册同名工具
    await writeFile(join(root, '.inkmind', 'local', 'auth.json'), JSON.stringify({}), 'utf-8')
    const { syncBuiltinTools } = await import('../../../src/main/tools/builtin-tools.js')
    await syncBuiltinTools()
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    expect(writeLog).toHaveBeenCalledWith('error', 'builtin-tools', expect.stringContaining('builtin_tool_unregister_failed'))
    // disposer 恢复正常后下一轮 sync 完成卸载
    throwOnDispose.clear()
    await syncBuiltinTools()
    expect(registeredBuiltinToolNames()).toEqual([])
  })

  it('dispose 时逐项容错：某个 disposer 抛错不影响其余注销', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    await saveBuiltinToolKey(join(root, '.inkmind'), 'jiang_de_kuai', 'sk-b')
    await saveBuiltinToolIntent('zhuque', true)
    await saveBuiltinToolIntent('jiang_de_kuai', true)
    await attachBuiltinTools(makeRegistry(new Set(), new Set(['detect_ai_text'])) as never)
    expect(registeredBuiltinToolNames().sort()).toEqual(['detect_ai_text', 'humanize_text'])
    disposeBuiltinTools()
    expect(registeredBuiltinToolNames()).toEqual([])
    expect(writeLog).toHaveBeenCalledWith('error', 'builtin-tools', expect.stringContaining('builtin_tool_dispose_failed'))
  })

  it('热重载同步失败只留痕（下一次会话仍可用）', async () => {
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', 'sk-a')
    await saveBuiltinToolIntent('zhuque', true)
    await attachBuiltinTools(makeRegistry() as never)
    expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text'])
    // 故障注入：updateSection 的读改写共用一次工作空间解析，跳过这一次让订阅回调里的同步读取抛错
    state.workspaceSkip = 1
    state.workspaceFail = true
    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(writeLog).toHaveBeenCalledWith(
      'error', 'builtin-tools', expect.stringContaining('builtin_tool_hot_reload_failed'),
    ))
    // 故障是一次性的：下一次同步恢复注册面
    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(registeredBuiltinToolNames()).toEqual(['detect_ai_text']))
  })
})

describe('写作参数仅配置项', () => {
  it('configOnly 不注册为模型工具', async () => {
    setAppConstants(structuredClone(allConstants))
    try {
      await attachBuiltinTools(makeRegistry() as never)
      expect(registeredBuiltinToolNames()).not.toContain('writing_params')
      expect(registeredBuiltinToolNames()).toEqual([])
      disposeBuiltinTools()
      expect(registeredBuiltinToolNames()).not.toContain('writing_params')
    } finally {
      setAppConstants(structuredClone(factoryConstants))
    }
  })

  it('requiresKey=false 且非 configOnly 的工具无需密钥直接注册', async () => {
    const next = structuredClone(factoryConstants)
    const freeTool = next.builtinTools.tools.find(item => item.id === 'zhuque')
    expect(freeTool).toBeTruthy()
    freeTool!.requiresKey = false
    freeTool!.alwaysEnabled = true
    setAppConstants(next)
    try {
      await attachBuiltinTools(makeRegistry() as never)
      expect(registeredBuiltinToolNames()).toContain('detect_ai_text')
    } finally {
      disposeBuiltinTools()
      setAppConstants(structuredClone(factoryConstants))
    }
  })
})

describe('工具变量（通用段）', () => {
  function withVariableTool(): void {
    const next = structuredClone(factoryConstants)
    next.builtinTools.tools.push({
      id: 'vars_tool',
      toolName: 'vars_tool',
      displayName: '变量工具',
      description: '测试变量',
      runtime: {},
      keyLabel: 'k',
      keyPlaceholder: 'p',
      variables: [
        { key: 'level', label: '等级', kind: 'number', default: '2', min: 1, max: 5 },
        { key: 'enabled', label: '开关', kind: 'boolean', default: 'true' },
        { key: 'label', label: '标签', kind: 'text', default: '默认' },
      ],
    } as never)
    setAppConstants(next)
  }

  it('合法变量整组落盘并回读；未知工具/未知变量/非法数字与布尔一律拒绝', async () => {
    withVariableTool()
    await saveBuiltinToolVariables('vars_tool', { level: '3', enabled: 'false', label: '自定义' })
    const status = (await builtinToolStatuses()).find(item => item.id === 'vars_tool')
    expect(status?.variables).toEqual({ level: '3', enabled: 'false', label: '自定义' })

    await expect(saveBuiltinToolVariables('no-such', {})).rejects.toThrow('未知的内置工具')
    await expect(saveBuiltinToolVariables('vars_tool', { nope: 'x' })).rejects.toThrow('不支持变量')
    await expect(saveBuiltinToolVariables('vars_tool', { level: 'abc' })).rejects.toThrow('必须是数字')
    await expect(saveBuiltinToolVariables('vars_tool', { level: '0' })).rejects.toThrow('不能小于')
    await expect(saveBuiltinToolVariables('vars_tool', { level: '9' })).rejects.toThrow('不能大于')
    await expect(saveBuiltinToolVariables('vars_tool', { enabled: 'maybe' })).rejects.toThrow('必须是 true 或 false')
  })

  it('range 变量校验并归一；变量段损坏时状态回退出厂默认', async () => {
    const next = structuredClone(factoryConstants)
    next.builtinTools.tools.push({
      id: 'vars_range',
      toolName: 'vars_range',
      displayName: '区间变量工具',
      description: '测试区间变量',
      runtime: {},
      keyLabel: 'k',
      keyPlaceholder: 'p',
      variables: [
        { key: 'ratio', label: '比例', kind: 'range', default: '3000-5000' },
        { key: 'noDefault', label: '空', kind: 'text' },
      ],
    } as never)
    setAppConstants(next)

    await saveBuiltinToolVariables('vars_range', { ratio: ' 100-200 ' })
    let status = (await builtinToolStatuses()).find(item => item.id === 'vars_range')
    expect(status?.variables).toEqual({ ratio: '100-200', noDefault: '' })
    await expect(saveBuiltinToolVariables('vars_range', { ratio: 'bad' })).rejects.toThrow('区间')

    await writeFile(join(root, '.inkmind', 'settings.yaml'), `${C().builtinTools.variablesNamespace}: bad\n`, 'utf-8')
    status = (await builtinToolStatuses()).find(item => item.id === 'vars_range')
    expect(status?.variables).toEqual({ ratio: '3000-5000', noDefault: '' })
  })
})

describe('humanize_text 边界分支', () => {
  it('超长单段按句末标点硬切、无标点段按上限硬切，块间 joiner 还原空行', () => {
    const config = { chunkMaxChars: 6, paragraphJoiner: '\n\n', sentenceEnd: '。' }
    const chunks = chunkHumanize('第一句。第二句。第三句。', config)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]?.text.endsWith('。')).toBe(true)
    // chunkMaxChars 是硬上限：无标点段与标点恰在窗口边界时都不得多切 1 个字符
    const hardCut = chunkHumanize('没有标点的超长段落内容', config)
    expect(hardCut.every(chunk => chunk.text.length <= config.chunkMaxChars)).toBe(true)
    expect(hardCut[0]?.text.length).toBe(6)
    expect(hardCut.map(chunk => chunk.joiner + chunk.text).join('')).toBe('没有标点的超长段落内容')
    const boundary = chunkHumanize('甲乙丙丁戊己。庚辛壬癸子丑。', config)
    expect(boundary.every(chunk => chunk.text.length <= config.chunkMaxChars)).toBe(true)
    expect(boundary.map(chunk => chunk.joiner + chunk.text).join('')).toBe('甲乙丙丁戊己。庚辛壬癸子丑。')
    // 标点位于窗口最后一个字符时应尽量按句切：前块 6 字（含句号）
    const atEdge = chunkHumanize('甲乙丙丁戊。庚辛', config)
    expect(atEdge[0]?.text).toBe('甲乙丙丁戊。')
    const paragraphs = chunkHumanize('段落一。\n\n段落二。', { ...config, chunkMaxChars: 100 })
    expect(paragraphs).toHaveLength(1)
    // 空段落与连续空行被跳过，不产生空块
    const blanks = chunkHumanize('段落一。\n\n\n\n\n\n段落二。', { ...config, chunkMaxChars: 100 })
    expect(blanks).toHaveLength(1)
  })

  it('单段硬切后的续行接缝不得插入段落空行（正文格式门禁）', () => {
    const config = { chunkMaxChars: 6, paragraphJoiner: '\n\n', sentenceEnd: '。' }
    const long = '甲'.repeat(10)
    const chunks = chunkHumanize(`开头。\n\n${long}`, config)
    const rebuilt = chunks.map(chunk => chunk.joiner + chunk.text).join('')
    expect(rebuilt).toBe(`开头。\n\n${long}`)
    // 硬切内部的续行 joiner 必为空串；只有上一段到本段首块的接缝是段落分隔
    expect(chunks[1]?.joiner).toBe('\n\n')
    expect(chunks.slice(2).every(chunk => chunk.joiner === '')).toBe(true)
  })

  it('合法 level 与 type 被采纳（不落回缺省）', () => {
    const config = readHumanizeRuntimeConfig()
    const normalized = normalizeHumanizeArgs({ text: '正文', level: config.levelMax, type: config.textTypes[1] ?? config.textTypes[0] }, config)
    expect(normalized.level).toBe(config.levelMax)
    expect(normalized.type).toBe(config.textTypes[1] ?? config.textTypes[0])
  })

  it('回传超过体积上限即中文拒绝；render 产出文本块', async () => {
    patchRuntime('jiang_de_kuai', { maxOutputBytes: 16 })
    stubFetchRaw('字'.repeat(64))
    const tool = asTool(createHumanizeTextTool('sk-test'))
    await expect(tool.execute({ text: '正文' })).rejects.toThrow('超出单次回传上限')
    const blocks = tool.output.render({}, '改写结果')
    expect(blocks).toEqual([{ type: 'text', text: '改写结果' }])
  })

  it('空响应正文按失败拒绝（HTTP 200 但无内容）', async () => {
    stubFetchRaw('   ')
    await expect(asTool(createHumanizeTextTool('sk-test')).execute({ text: '正文' }))
      .rejects.toThrow('响应为空正文')
  })

  it('HTTP 非 2xx 且响应体为空时回落 statusText；响应体读取失败同样回落', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500, statusText: 'Server Error' })))
    await expect(asTool(createHumanizeTextTool('sk-test')).execute({ text: '正文' }))
      .rejects.toThrow('HTTP 500：Server Error')

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      text: () => Promise.reject(new Error('socket 已断开')),
    })))
    await expect(asTool(createHumanizeTextTool('sk-test')).execute({ text: '正文' }))
      .rejects.toThrow('HTTP 502：Bad Gateway')
  })
})

describe('detect_ai_text 边界分支', () => {
  it('响应非法 JSON / 顶层非对象 / 推理未成功 均计入 failures', async () => {
    const tool = asTool(createDetectAiTextTool('sk-test'))
    stubFetchRaw('not-json')
    let report = JSON.parse(String(await tool.execute({ text: '正文内容' }))) as { failures: Array<{ error: string }> }
    expect(report.failures[0]?.error).toContain('不是合法 JSON')

    stubFetchRaw('[]')
    report = JSON.parse(String(await tool.execute({ text: '正文内容' }))) as { failures: Array<{ error: string }> }
    expect(report.failures[0]?.error).toContain('顶层不是对象')

    stubFetchRaw(JSON.stringify({ status: 'failed', msg: '上游崩了' }))
    report = JSON.parse(String(await tool.execute({ text: '正文内容' }))) as { failures: Array<{ error: string }> }
    expect(report.failures[0]?.error).toContain('推理未成功：上游崩了')
  })

  it('多行文本的段级行号回映与位置回退（无 position 时按文本查找）', async () => {
    stubFetchJson({
      status: 'success',
      labels_ratio: { '0': 0.5, '1': 0.5, '2': 0 },
      softmax_confidence: 0.1,
      ratio_confidence: 0.1,
      segment_labels: [
        // 无 position：按 segment text 在原文中的位置回映
        { label: 1, conf: 0.9, text: '第二行是 AI 写的' },
        // 有 position（原文区间）且与文本一致
        { label: 2, conf: 0.6, text: '第三行疑似', position: [21, 26] },
      ],
    })
    const output = JSON.parse(String(await asTool(createDetectAiTextTool('sk-test')).execute({ text: '第一行。\n第二行是 AI 写的\n第三行疑似' }))) as {
      files: Array<{ segments: Array<{ lines: [number, number]; verdict: string }>; flagged: { covered: number } }>
      goal: { status: string }
    }
    const segments = output.files[0]?.segments ?? []
    expect(segments.length).toBeGreaterThan(0)
    expect(segments.some(segment => segment.lines[0] === 2)).toBe(true)
    expect(output.goal.status).toBe('fail')
  })

  it('超长单段按句末标点切块（含疑似占比落在达标区间时的 pass 判定）', async () => {
    // 段落上限 30：单段 100 字必须切块；每块回传 AI 占比 0 / 疑似 0.1 → 整体 pass
    patchRuntime('zhuque', { chunkMaxChars: 30, maxTextChars: 100_000 })
    stubFetchJson({
      status: 'success',
      labels_ratio: { '0': 0.9, '1': 0, '2': 0.1 },
      softmax_confidence: 0.1,
      ratio_confidence: 0.1,
      segment_labels: [{ label: 0, conf: 0.1, text: 'x' }],
    })
    const text = `${'这是句子。'.repeat(20)}` // 100 字
    const output = JSON.parse(String(await asTool(createDetectAiTextTool('sk-test')).execute({ text }))) as {
      files: Array<{ chunks: number; chunkDetail: unknown[] }>
      summary: { calls: number }
      goal: { status: string; pass: boolean; advice: string }
    }
    expect(output.files[0]?.chunks).toBeGreaterThan(1)
    expect(output.summary.calls).toBeGreaterThan(1)
    expect(output.goal.status).toBe('pass')
    expect(output.goal.pass).toBe(true)
    expect(output.goal.advice).toContain('达到目标')
  })

  it('短段在前、合并超限时先落前段再缓存本段（多段混排的切块顺序）', () => {
    const config = readDetectRuntimeConfig()
    const short = '一段十六字的内容凑够长度'
    const second = '第二段也有十二个字左右'
    const chunks = chunkDetect(`${short}\n\n${second}\n\n第三段`, { ...config, chunkMaxChars: 20 })
    expect(chunks).toHaveLength(2)
    expect(chunks[0]?.text).toBe(short)
    expect(chunks[1]?.text).toContain(second)
    expect(chunks[1]?.text).toContain('第三段')
  })

  it('判定落在疑似区间时理由直述区间；未达标且另有缺检时补检提示', async () => {
    patchRuntime('zhuque', { maxOutputBytes: 200_000 })
    stubFetchJson({
      status: 'success',
      labels_ratio: { '0': 0.3, '1': 0.6, '2': 0.1 },
      softmax_confidence: 0.1,
      ratio_confidence: 0.1,
      segment_labels: [{ label: 1, conf: 0.9, text: '嫌疑片段' }],
    })
    const output = JSON.parse(String(await asTool(createDetectAiTextTool('sk-test')).execute({ text: '正文内容' }))) as {
      files: Array<{ reasons: string[] }>
      goal: { status: string; advice: string }
    }
    expect(output.goal.status).toBe('fail')
    expect(output.files[0]?.reasons.join('')).toContain('AI 占比')
    expect(output.goal.advice).toContain('未达到目标')
  })

  it('结果体积先裁逐段摘录（segmentsTrimmed），仍超上限则失败关闭', async () => {
    // 第一段配置：原始 JSON 超限、裁剪后不超限
    stubFetchJson({
      status: 'success',
      labels_ratio: { '0': 1, '1': 0, '2': 0 },
      softmax_confidence: 0.1,
      ratio_confidence: 0.1,
      segment_labels: [{ label: 0, conf: 0.9, text: '很长的片段文本'.repeat(400) }],
    })
    patchRuntime('zhuque', { maxOutputBytes: 4000, maxSegmentText: 4000 })
    let output = JSON.parse(String(await asTool(createDetectAiTextTool('sk-test')).execute({ text: '正文内容'.repeat(20) }))) as {
      segmentsTrimmed?: boolean
    }
    expect(output.segmentsTrimmed).toBe(true)

    // 第二段配置：连裁剪后的体量都放不下 → 失败关闭（抛中文错误，不产出半截结果）
    patchRuntime('zhuque', { maxOutputBytes: 60 })
    await expect(asTool(createDetectAiTextTool('sk-test')).execute({ text: '正文内容' }))
      .rejects.toThrow('结果体积超过单次回传上限')
  })

  it('最可疑条目与 render 面：非人工条目进入 worst 列表，render 产出文本块', async () => {
    const tool = asTool(createDetectAiTextTool('sk-test'))
    stubFetchJson({
      status: 'success',
      labels_ratio: { '0': 0, '1': 0.9, '2': 0.1 },
      softmax_confidence: 0.9,
      ratio_confidence: 0.9,
      segment_labels: [{ label: 1, conf: 0.95, text: 'AI 片段' }],
    })
    const output = JSON.parse(String(await tool.execute({ text: '正文内容' }))) as {
      summary: { worst: Array<{ path: string; verdict: string }> }
      goal: { status: string }
    }
    expect(output.goal.status).toBe('fail')
    expect(output.summary.worst).toHaveLength(1)
    expect(output.summary.worst[0]?.verdict).toBe('AI 生成')
    expect(tool.output.render({}, '{"ok":true}')).toEqual([{ type: 'text', text: '{"ok":true}' }])
  })
})

describe('内置工具密钥与声明面（补充）', () => {
  it('密钥以密文落盘且可清除；状态清单反映开关意图', async () => {
    const agentDir = join(root, '.inkmind')
    await saveBuiltinToolKey(agentDir, 'jiang_de_kuai', 'sk-plain')
    const auth = JSON.parse(await readFile(join(agentDir, 'local', 'auth.json'), 'utf-8')) as Record<string, string>
    const entry = auth[`${C().builtinTools.keyRefPrefix}jiang_de_kuai`]
    expect(typeof entry).toBe('string')
    expect(entry).not.toContain('sk-plain')
    expect(existsSync(join(agentDir, 'local', 'auth.json'))).toBe(true)

    await saveBuiltinToolIntent('jiang_de_kuai', false)
    const statuses = await builtinToolStatuses()
    expect(statuses.find(status => status.id === 'jiang_de_kuai')).toMatchObject({ enabled: false, hasKey: true })

    // 空串即清除：条目删除
    await saveBuiltinToolKey(agentDir, 'jiang_de_kuai', '')
    const after = JSON.parse(await readFile(join(agentDir, 'local', 'auth.json'), 'utf-8')) as Record<string, string>
    expect(after[`${C().builtinTools.keyRefPrefix}jiang_de_kuai`]).toBeUndefined()
  })
})
