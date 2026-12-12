/**
 * 出厂配置读取单元测试（src/main/fs/builtin-defaults.ts）
 *
 * 覆盖 resolveBundledDefaultsDir 三级回退（env 注入 → app.getAppPath 候选 → 向上查找 → 全失败抛中文错）
 * 与模块级 cachedBundledDir 缓存语义、readBundleText 的词法/真实身份双重路径围栏与 readBundleJson
 * 失败中文错误、parsePipelineTemplatesFile 各形状、四份出厂矩阵畸形条目中文错误、
 * listBundledSkills 目录缺失中文错误与链接条目 fail-closed。
 *
 * 模块级缓存要求每个场景 vi.resetModules() + 动态 import 取全新模块实例；
 * resetModules 会同时重置 shared/app-config 持有者，须先对新实例重新 setAppConstants。
 * 假 defaults 目录树用 mkdtemp 构造（锚点文件名取协议常量 CONSTANTS_FILE/DEFAULTS_DIR_NAME），
 * env INKMIND_DEFAULTS_DIR 指过去，测试后还原。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, realpath, symlink } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

// electron mock：app.getAppPath 可控（返回假安装根 / 抛错模拟 electron 不可用）
const { mockGetAppPath } = vi.hoisted(() => ({ mockGetAppPath: vi.fn() }))
vi.mock('electron', () => ({
  app: {
    getAppPath: (...args: unknown[]) => mockGetAppPath(...args),
  },
}))

import type * as NodeFs from 'node:fs'
// node:fs 部分 mock：existsSync 可控（默认委托真实实现；「全失败」场景返回 false 让向上查找走到根）
const { mockExistsSync } = vi.hoisted(() => ({ mockExistsSync: vi.fn() }))
vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof NodeFs>()
  const wrapped = (...args: Parameters<typeof mod.existsSync>) => mockExistsSync(...args)
  return { ...mod, existsSync: wrapped, default: { ...mod, existsSync: wrapped } }
})
const actualFs = await vi.importActual<typeof NodeFs>('node:fs')

// node:fs/promises 部分 mock：lstat 可控（默认委托真实实现；「单条条目访问失败」场景注入抛错，
// 驱动 listBundledSkills 的逐条容错 catch 留痕——该放行分支须在单测口径下可达）
const { mockLstat } = vi.hoisted(() => ({ mockLstat: vi.fn() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs/promises')>()
  return { ...mod, lstat: (...args: Parameters<typeof mod.lstat>) => mockLstat(...args) }
})
const actualFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

import { C } from '../../../src/shared/app-config.js'
import { CONSTANTS_FILE, DEFAULTS_DIR_NAME } from '../../../src/shared/protocol.js'
import { agentIds } from '../../../src/shared/types/agent.js'
import type { AppConstants } from '../../../src/shared/app-constants.js'
import type * as BuiltinDefaultsModule from '../../../src/main/fs/builtin-defaults.js'

// 常量快照：setupFiles 已填充；vi.resetModules() 后用于重新填充新模块实例
const CONSTANTS = C() as AppConstants

const ENV_KEY = 'INKMIND_DEFAULTS_DIR'
const originalEnv = process.env[ENV_KEY]

/** 取全新 builtin-defaults 模块实例（模块级 cachedBundledDir 随实例重置）。
 *  动态 import 是刻意的模块加载边界测试：静态导入拿不到 resetModules 后的新实例。 */
async function freshModule(): Promise<typeof BuiltinDefaultsModule> {
  vi.resetModules()
  const cfg = await import('../../../src/shared/app-config.js')
  cfg.setAppConstants(CONSTANTS)
  return await import('../../../src/main/fs/builtin-defaults.js')
}

const tempDirs: string[] = []

/** 构造假 defaults 捆绑目录树：files 键为目录内相对路径 */
async function makeBundle(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'inkmind-bundle-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const file = join(dir, rel)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content, 'utf-8')
  }
  return dir
}

beforeEach(() => {
  mockExistsSync.mockImplementation(actualFs.existsSync)
  mockLstat.mockImplementation(actualFsPromises.lstat)
  mockGetAppPath.mockReset()
})

afterEach(() => {
  // env 还原：不得泄漏到其它测试文件（worker 可能复用进程）
  if (originalEnv === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = originalEnv
})

afterAll(async () => {
  for (const dir of tempDirs) await rmWithRetry(dir)
})

describe('resolveBundledDefaultsDir 三级回退', () => {
  it('env 注入优先且无需锚点文件，模块级缓存后不再重读 env', async () => {
    const dir = await makeBundle({})
    process.env[ENV_KEY] = dir
    const mod = await freshModule()

    expect(mod.resolveBundledDefaultsDir()).toBe(dir)

    // 缓存语义：env 改写后同实例仍返回首次解析结果
    const other = await makeBundle({})
    process.env[ENV_KEY] = other
    expect(mod.resolveBundledDefaultsDir()).toBe(dir)
  })

  it('env 缺失时用 app.getAppPath()/defaults 候选（须含 constants.json 锚点）', async () => {
    delete process.env[ENV_KEY]
    const appRoot = await makeBundle({ [join(DEFAULTS_DIR_NAME, CONSTANTS_FILE)]: '{}' })
    // makeBundle 返回的是含 defaults/ 的宿主根目录本身即 appRoot 语义
    mockGetAppPath.mockReturnValue(appRoot)
    const mod = await freshModule()

    const resolved = mod.resolveBundledDefaultsDir()
    expect(resolved).toBe(join(appRoot, DEFAULTS_DIR_NAME))
    // 命中候选后写入缓存：再次调用不再触碰 app.getAppPath
    mockGetAppPath.mockImplementation(() => { throw new Error('不应再被调用') })
    expect(mod.resolveBundledDefaultsDir()).toBe(resolved)
  })

  it('app 候选无锚点且向上查找全部失败时抛中文安装完整性错误', async () => {
    delete process.env[ENV_KEY]
    const appRoot = await makeBundle({})
    mockGetAppPath.mockReturnValue(appRoot)
    // 向上查找探测一律落空：走到文件系统根后 break 并抛错
    mockExistsSync.mockReturnValue(false)
    const mod = await freshModule()

    expect(() => mod.resolveBundledDefaultsDir()).toThrow('无法定位内置默认值目录（defaults/），请检查应用安装完整性')
  })

  it('electron 不可用（getAppPath 抛错）时回退向上查找定位仓库 defaults/', async () => {
    delete process.env[ENV_KEY]
    mockGetAppPath.mockImplementation(() => { throw new Error('electron app 在单测中不可用') })
    const mod = await freshModule()

    const resolved = mod.resolveBundledDefaultsDir()
    expect(resolved.endsWith(DEFAULTS_DIR_NAME)).toBe(true)
    expect(actualFs.existsSync(join(resolved, CONSTANTS_FILE))).toBe(true)
  })
})

describe('readBundleText / readBundleJson', () => {
  it('读取捆绑文本成功；缺失文件抛中文读取失败错误', async () => {
    const dir = await makeBundle({ 'some.txt': '出厂内容' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()

    expect(await mod.readBundleText('some.txt')).toBe('出厂内容')
    await expect(mod.readBundleText('gone.txt')).rejects.toThrow('内置默认值文件读取失败（gone.txt）')
  })

  it('解析捆绑 JSON 成功；非法 JSON 抛中文错误', async () => {
    const dir = await makeBundle({ 'ok.json': '{"a":1}', 'bad.json': '{{{' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()

    expect(await mod.readBundleJson('ok.json')).toEqual({ a: 1 })
    await expect(mod.readBundleJson('bad.json')).rejects.toThrow('内置默认值文件不是合法 JSON（bad.json）')
  })

  it('词法守卫：绝对路径/盘符/.. 遍历/空串与 \\0 拒绝（不读盘）', async () => {
    const dir = await makeBundle({ 'some.txt': '出厂内容' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()

    await expect(mod.readBundleText('/etc/passwd')).rejects.toThrow('内置默认值文件路径必须为相对路径')
    await expect(mod.readBundleText('C:/Windows/win.ini')).rejects.toThrow('内置默认值文件路径必须为相对路径')
    await expect(mod.readBundleText('../逃逸.txt')).rejects.toThrow('内置默认值文件路径不得包含路径遍历')
    await expect(mod.readBundleText('skills/../../逃逸.txt')).rejects.toThrow('内置默认值文件路径不得包含路径遍历')
    await expect(mod.readBundleText('some\0.txt')).rejects.toThrow('内置默认值文件路径无效')
    await expect(mod.readBundleText('./')).rejects.toThrow('内置默认值文件路径无效')
  })

  it('真实身份守卫：捆绑内指向根外的目录链接按真实路径越界拒绝', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-bundle-outside-'))
    try {
      await writeFile(join(outside, 'evil.txt'), '根外内容', 'utf-8')
      const dir = await makeBundle({})
      // 捆绑内放一个指向根外的目录链接：词法仍在 defaults/ 内，真实身份在根外 → 拒绝
      await symlink(outside, join(dir, 'escape'), 'junction')
      process.env[ENV_KEY] = dir
      const mod = await freshModule()

      await expect(mod.readBundleText('escape/evil.txt')).rejects.toThrow('内置默认值文件真实路径越界')
    } finally {
      await rmWithRetry(outside)
    }
  })
})

describe('readBundledAgentPresets', () => {
  it('按常量路径读取捆绑代理配置文本（YAML 注释原样保留）', async () => {
    const presets = [
      '# 注释保留',
      '- id: inkmind-system-prompt',
      "  name: '@deepseek-ai/dsh-system-prompt'",
      '  config:',
      "    personaSuffix: '出厂基础提示词'",
      '',
    ].join('\n')
    const dir = await makeBundle({ [C().paths.agentPresetsFile]: presets })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()

    expect(await mod.readBundledAgentPresets()).toBe(presets)
  })
})

describe('readBundledPipelineTemplates 形状校验', () => {
  const rel = C().paths.pipelineTemplatesFile

  it('合法 JSON 但为 null/数组时抛「必须是对象」中文错误', async () => {
    const dir = await makeBundle({ [rel]: 'null' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledPipelineTemplates()).rejects.toThrow(`内置默认值文件无效（${rel}）：必须是对象`)

    const dir2 = await makeBundle({ [rel]: '[1,2]' })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    await expect(mod2.readBundledPipelineTemplates()).rejects.toThrow('必须是对象')
  })

  it('缺少 templates 数组时抛中文错误；合法形状原样返回条目', async () => {
    const dir = await makeBundle({ [rel]: '{"other":1}' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledPipelineTemplates()).rejects.toThrow(`内置默认值文件无效（${rel}）：缺少 templates 数组`)

    const dir2 = await makeBundle({ [rel]: '{"templates":[{"id":"t1"}]}' })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    expect(await mod2.readBundledPipelineTemplates()).toEqual([{ id: 't1' }])
  })
})

describe('readBundledToolBindings 结构校验', () => {
  const rel = join(C().paths.agentDir, C().paths.toolBindingsFile)
  // 通用代理与其余内置代理同表逐项维护（绑定表是工具能力的唯一真源）：结构校验取首个内置代理
  const agent = [...agentIds()].find(id => id !== C().agents.generalId)!

  it('顶层非对象 / bindings 缺失或非对象分别抛对应中文错误', async () => {
    const dir = await makeBundle({ [rel]: '[]' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledToolBindings()).rejects.toThrow(`内置默认值文件无效（${rel}）：必须是对象`)

    const dir2 = await makeBundle({ [rel]: '{}' })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    await expect(mod2.readBundledToolBindings()).rejects.toThrow('bindings 必须是对象')

    const dir3 = await makeBundle({ [rel]: '{"bindings":[1]}' })
    process.env[ENV_KEY] = dir3
    const mod3 = await freshModule()
    await expect(mod3.readBundledToolBindings()).rejects.toThrow('bindings 必须是对象')
  })

  it('代理条目非字符串数组抛中文错误；合法绑定返回 bindings 键内容（含 MCP 整台通配项）', async () => {
    const dir = await makeBundle({ [rel]: JSON.stringify({ bindings: { [agent]: 'read' } }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledToolBindings()).rejects.toThrow(`bindings.${agent} 必须是字符串数组`)

    const dir2 = await makeBundle({ [rel]: JSON.stringify({ bindings: { [agent]: ['read', 7] } }) })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    await expect(mod2.readBundledToolBindings()).rejects.toThrow('必须是字符串数组')

    const dir3 = await makeBundle({ [rel]: JSON.stringify({ bindings: { [agent]: ['read', 'write', 'mcp__files__*'] } }) })
    process.env[ENV_KEY] = dir3
    const mod3 = await freshModule()
    expect(await mod3.readBundledToolBindings()).toEqual({ [agent]: ['read', 'write', 'mcp__files__*'] })
  })

  it('general 行是合法的出厂条目（通用代理与其余内置代理同表维护，读取器原样返回）', async () => {
    const generalId = C().agents.generalId
    const dir = await makeBundle({ [rel]: JSON.stringify({ bindings: { [generalId]: ['read', 'write'] } }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    expect(await mod.readBundledToolBindings()).toEqual({ [generalId]: ['read', 'write'] })
  })
})

describe('readBundledSkillBindings 结构校验', () => {
  // 通用代理走技能全集豁免，取 general 之外的首个内置代理做结构校验
  const agent = [...agentIds()].find(id => id !== C().agents.generalId)!
  const rel = join(C().paths.agentDir, C().paths.skillBindingsFile)

  it('bindings 缺失或非对象抛中文错误', async () => {
    const dir = await makeBundle({ [rel]: '{}' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledSkillBindings()).rejects.toThrow(`内置默认值文件无效（${rel}）：bindings 必须是对象`)

    const dir2 = await makeBundle({ [rel]: '{"bindings":[1]}' })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    await expect(mod2.readBundledSkillBindings()).rejects.toThrow('bindings 必须是对象')
  })

  it('代理条目非字符串数组抛中文错误；合法绑定返回 bindings 键内容', async () => {
    const dir = await makeBundle({ [rel]: JSON.stringify({ bindings: { [agent]: 'x' } }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledSkillBindings()).rejects.toThrow(`bindings.${agent} 必须是字符串数组`)

    const dir2 = await makeBundle({ [rel]: JSON.stringify({ bindings: { [agent]: ['skill-a'] } }) })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    expect(await mod2.readBundledSkillBindings()).toEqual({ [agent]: ['skill-a'] })
  })

  it('general 行按非法条目拒绝（通用代理走技能全集豁免，出厂不接受其行）', async () => {
    const generalId = C().agents.generalId
    const dir = await makeBundle({ [rel]: JSON.stringify({ bindings: { [generalId]: ['skill-a'] } }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledSkillBindings()).rejects.toThrow('通用代理走技能全集豁免，不接受 general 行')
  })

  it('readBundledDisabledSkills：缺键回空清单、非字符串元素过滤、非数组抛错', async () => {
    const dir = await makeBundle({ [rel]: JSON.stringify({ bindings: {} }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledDisabledSkills()).resolves.toEqual([])

    const dir2 = await makeBundle({ [rel]: JSON.stringify({ bindings: {}, disabled: ['a', 1, 'b'] }) })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    await expect(mod2.readBundledDisabledSkills()).resolves.toEqual(['a', 'b'])

    const dir3 = await makeBundle({ [rel]: JSON.stringify({ bindings: {}, disabled: 'x' }) })
    process.env[ENV_KEY] = dir3
    const mod3 = await freshModule()
    await expect(mod3.readBundledDisabledSkills()).rejects.toThrow('disabled 必须是数组')
  })
})

describe('readBundledDirectoryMapping 结构校验', () => {
  const rel = join(C().paths.agentDir, C().paths.directoryMappingFile)
  const agent = [...agentIds()][0]!

  it('顶层非对象 / 代理 ID 非字符串分别抛中文错误', async () => {
    const dir = await makeBundle({ [rel]: '[]' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledDirectoryMapping()).rejects.toThrow(`内置默认值文件无效（${rel}）：必须是对象`)

    const dir2 = await makeBundle({ [rel]: JSON.stringify({ '正文/': 7 }) })
    process.env[ENV_KEY] = dir2
    const mod2 = await freshModule()
    await expect(mod2.readBundledDirectoryMapping()).rejects.toThrow('正文/ 的代理 ID 必须是字符串')
  })

  it('合法映射返回路径前缀到代理 ID 的记录', async () => {
    const dir = await makeBundle({ [rel]: JSON.stringify({ '正文/': agent }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    expect(await mod.readBundledDirectoryMapping()).toEqual({ '正文/': agent })
  })
})

describe('listBundledSkills', () => {
  it('技能目录缺失时抛中文错误', async () => {
    const dir = await makeBundle({})
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.listBundledSkills()).rejects.toThrow(`内置技能目录读取失败（${C().paths.skillsDir}/）`)
  })

  it('只枚举技能包子目录：散文件忽略，dir 为技能包真实路径', async () => {
    const skills = C().paths.skillsDir
    const dir = await makeBundle({
      [join(skills, 'beta', 'SKILL.md')]: '# beta',
      [join(skills, 'alpha', 'SKILL.md')]: '# alpha',
      [join(skills, 'loose.txt')]: '散文件',
    })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()

    // dir 取真实路径：Windows 上 tmpdir() 常为 8.3 短名（如 C:\Users\ADMINI~1\...），
    // realpath 会展开成长名，目录身份以真实路径为唯一口径
    const realDir = await realpath(dir)
    const skillsList = (await mod.listBundledSkills()).sort((a, b) => a.id.localeCompare(b.id))
    expect(skillsList).toEqual([
      { id: 'alpha', dir: join(realDir, skills, 'alpha') },
      { id: 'beta', dir: join(realDir, skills, 'beta') },
    ])
  })

  it('单条 lstat 失败：跳过该条目并继续枚举其余（不牺牲其它出厂技能，catch 分支留痕）', async () => {
    const skills = C().paths.skillsDir
    const dir = await makeBundle({
      [join(skills, 'alpha', 'SKILL.md')]: '# alpha',
      [join(skills, 'broken', 'SKILL.md')]: '# broken',
    })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    // 仅让 broken 条目的 lstat 抛错：枚举继续、离场条目不上清单、其余技能照常返回
    mockLstat.mockImplementation(async (...args: Parameters<typeof actualFsPromises.lstat>) => {
      if (String(args[0]).endsWith('broken')) throw new Error('模拟条目不可访问')
      return actualFsPromises.lstat(...args)
    })

    const realDir = await realpath(dir)
    expect(await mod.listBundledSkills()).toEqual([{ id: 'alpha', dir: join(realDir, skills, 'alpha') }])
  })

  it('指向根外的技能目录链接 fail-closed 跳过（不进入出厂技能清单）', async () => {
    const skills = C().paths.skillsDir
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-bundle-skills-outside-'))
    try {
      await writeFile(join(outside, 'SKILL.md'), '# 根外技能', 'utf-8')
      const dir = await makeBundle({
        [join(skills, 'real', 'SKILL.md')]: '# real',
      })
      await symlink(outside, join(dir, skills, 'linked'), 'junction')
      process.env[ENV_KEY] = dir
      const mod = await freshModule()

      const realDir = await realpath(dir)
      expect(await mod.listBundledSkills()).toEqual([{ id: 'real', dir: join(realDir, skills, 'real') }])
    } finally {
      await rmWithRetry(outside)
    }
  })
})

describe('readBundledScopeMatrix 结构校验', () => {
  const rel = join(C().paths.agentDir, C().paths.scopeMatrixFile)
  const agent = [...agentIds()][0]!

  it('顶层非对象 / 作用域值非法分别抛对应中文错误', async () => {
    const dir = await makeBundle({ [rel]: '[]' })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledScopeMatrix()).rejects.toThrow(`内置默认值文件无效（${rel}）：必须是对象`)

    // 合法 JSON 但作用域不在 list/novel/both 之内：出厂文件损坏必须显式暴露，不得静默按缺省处理
    for (const bad of ['everywhere', 1, null, ['novel']]) {
      const dir2 = await makeBundle({ [rel]: JSON.stringify({ [agent]: bad }) })
      process.env[ENV_KEY] = dir2
      const mod2 = await freshModule()
      await expect(mod2.readBundledScopeMatrix()).rejects.toThrow(`内置默认值文件无效（${rel}）：代理 ${agent} 的作用域必须是 list/novel/both`)
    }
  })

  it('合法矩阵按代理返回作用域', async () => {
    const dir = await makeBundle({ [rel]: JSON.stringify({ [agent]: 'both' }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    expect(await mod.readBundledScopeMatrix()).toEqual({ [agent]: 'both' })
  })
})

describe('readBundledChineseVariantPairs 结构校验', () => {
  // 相对路径真源 = constants.bodyInspect.variantPairsFile（正文格式判定与对话自检工具共用同一份数据）
  const rel = C().bodyInspect.variantPairsFile

  it('traditionalToSimplified 缺失 / 非字符串 / 空串抛对应中文错误', async () => {
    for (const content of ['{}', '{"traditionalToSimplified":42}', '{"traditionalToSimplified":""}']) {
      const dir = await makeBundle({ [rel]: content })
      process.env[ENV_KEY] = dir
      const mod = await freshModule()
      await expect(mod.readBundledChineseVariantPairs(rel)).rejects.toThrow('traditionalToSimplified 必须是非空字符串')
    }
  })

  it('对照串长度非偶数（不成对）抛中文错误；合法对照串原样返回', async () => {
    const broken = await makeBundle({ [rel]: '{"traditionalToSimplified":"繁繁简"}' })
    process.env[ENV_KEY] = broken
    const modBroken = await freshModule()
    await expect(modBroken.readBundledChineseVariantPairs(rel)).rejects.toThrow('traditionalToSimplified 必须成对出现')

    const ok = await makeBundle({ [rel]: '{"traditionalToSimplified":"繁简繁简"}' })
    process.env[ENV_KEY] = ok
    const modOk = await freshModule()
    expect(await modOk.readBundledChineseVariantPairs(rel)).toBe('繁简繁简')
  })
})

describe('危险键 fail-closed（DANGEROUS_KEYS）', () => {
  it('工具绑定表条目键命中 __proto__/constructor/prototype 抛中文危险键错误（不静默丢失）', async () => {
    const rel = join(C().paths.agentDir, C().paths.toolBindingsFile)
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      // 计算键字面量创建自有属性（JSON.stringify/parse 全程保留），模拟被改坏的出厂文件
      const dir = await makeBundle({ [rel]: JSON.stringify({ bindings: { [key]: ['read'] } }) })
      process.env[ENV_KEY] = dir
      const mod = await freshModule()
      await expect(mod.readBundledToolBindings()).rejects.toThrow(`内置默认值文件无效（${rel}）：${key} 为危险键`)
    }
    // 守卫抛错即未走到 result[key]= 直赋：Object.prototype 未被改写
    expect(({} as Record<string, unknown>).read).toBeUndefined()
  })

  it('目录映射同样拒绝危险键（六读取器共享 assertSafeEntryKey 守卫）', async () => {
    const rel = join(C().paths.agentDir, C().paths.directoryMappingFile)
    const dir = await makeBundle({ [rel]: JSON.stringify({ ['__proto__']: 'x' }) })
    process.env[ENV_KEY] = dir
    const mod = await freshModule()
    await expect(mod.readBundledDirectoryMapping()).rejects.toThrow(`内置默认值文件无效（${rel}）：__proto__ 为危险键`)
  })
})
