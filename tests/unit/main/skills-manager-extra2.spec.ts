/**
 * 技能管理器补充覆盖（extra2，不改动既有 skills-manager.spec / skills-manager-extra.spec）
 *
 * 覆盖既有测试未触达的错误与边界路径（真实临时目录 + node:fs/promises 故障注入，
 * 注入规则按方法 + 路径谓词精确命中，默认全量委托真实实现——沿用 json-ops-extra.spec.ts
 * 的 hoisted 开关 + importOriginal 兜底模式）：
 * - resolveSkillDir：无效 ID / 目录直接命中 / 候选为普通文件 / 未安装 / 单文件形态 /
 *   按清单 id 补查 / skills 目录缺失（静默）与被文件占用（留痕）/ 扫描不可读条目跳过续扫
 * - listSkillFiles：skills 路径被普通文件占用（非 ENOENT 故障留痕后按空列表处理）；清单 author 生效
 * - 安装残留自愈：.tmp- 精确名条目（空基名不参与 .bak- 匹配）/ 回收目录创建失败、
 *   移入失败（残留原地保留）/ skills 目录读取失败跳过自愈 / 回收目录滚动清理与删除失败静默跳过
 * - 安装源过滤：非 .md 杂项文件与无 SKILL.md 目录静默跳过（不产生 skipped 记录）
 * - cp/rename 失败：skipped 原因的 Error 与非 Error 形态、覆盖安装失败回滚旧版本、
 *   备份未建立时不得删除旧版本、回滚清理再失败时数据保留在备份中
 * - 安装成功路径清理失败：备份删除失败静默保留、跨形态残留清理（双向）与清理失败时显式报告 skipped
 * - uninstallSkill：清单 id 与目录名不同时按清单 id 定位卸载 / 同 id 双形态并存一并删除
 * - 安装临时路径唯一化：陈旧 .tmp-<id>-<uuid> 残留不再与本轮临时路径碰撞，移入回收目录
 * - 技能脚本声明：parseSkillScriptDeclarations fail-closed（显式 null/越界路径/危险键/冲突声明）
 *   与 readSkillScriptPolicySync 的出厂捆绑隐式合成（第三方包恒 fail-closed）
 * - 脚本声明解析 fail-closed：显式 null 拒绝、危险键（__proto__/constructor/prototype）拒绝、
 *   零原型命令表、重复声明幂等与冲突拒绝
 * - readSkillScriptPolicySync：目录/清单形态守卫、出厂捆绑技能按包内 scripts/ 合成位置参数声明、
 *   非捆绑目录不合成、scripts 链接与非脚本扩展名条目跳过
 * - 技能树链接拒绝：枚举/resolveSkillDir 跳过链接型目录、安装源树含链接整体拒绝
 *
 * 故障注入按「路径前缀 + 方法」命中：安装临时目录与备份名现为每次安装唯一的
 * .tmp-<id>-<uuid> / <target>.bak-<uuid>（取代旧的固定 .tmp-<id> 与时间戳备份），
 * 谓词一律用 startsWith 前缀匹配。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi, type MockInstance } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { symlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  listSkillFiles,
  listSkillTree,
  loadDisabledSkills,
  loadSkillBindings,
  onSkillsChanged,
  parseSkillScriptDeclarations,
  readSkillScriptPolicySync,
  resolveSkillDir,
  resolveSkillsForAgent,
  saveSkillBindings,
  setSkillDisabled,
  installSkillsFromDirectory,
  uninstallSkill,
} from '../../../src/main/skills/skills-manager'
import { C } from '../../../src/shared/app-config'
import { saveCustomAgent } from '../../../src/main/fs/custom-agent-store'
import type { SkillScriptPathSpec } from '../../../src/shared/types/skills'
import { rmWithRetry } from '../../helpers/cleanup'

// ============================================================
// 故障注入基础设施：规则按方法 + 参数谓词命中，未命中一律委托真实实现
// ============================================================
interface FailRule {
  method: 'stat' | 'lstat' | 'readdir' | 'mkdir' | 'rename' | 'rm' | 'cp' | 'writeFile' | 'readFile'
  match: (args: unknown[]) => boolean
  error: unknown
  /** 命中一次后移除规则 */
  once?: boolean
  /** 放行前 N 次命中（如预清理 rm 放行、仅让失败路径的 rm 拒绝） */
  skip?: number
  seen?: number
}

const ctl = vi.hoisted(() => ({
  rules: [] as unknown[] as FailRule[],
  existsHit: null as string | null,
  lstatSyncThrows: null as string | null,
}))
const rules = ctl.rules

function errno(code: string, message = `模拟故障: ${code}`): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const wrap = (method: FailRule['method']) => {
    const orig = actual[method] as unknown as (...args: unknown[]) => Promise<unknown>
    return ((...args: unknown[]): Promise<unknown> => {
      for (const rule of rules) {
        if (rule.method !== method || !rule.match(args)) continue
        rule.seen = (rule.seen ?? 0) + 1
        if (rule.skip !== undefined && rule.seen <= rule.skip) continue
        if (rule.once) rules.splice(rules.indexOf(rule), 1)
        return Promise.reject(rule.error)
      }
      return orig(...args)
    }) as unknown
  }
  return {
    ...actual,
    stat: wrap('stat'),
    lstat: wrap('lstat'),
    readdir: wrap('readdir'),
    mkdir: wrap('mkdir'),
    rename: wrap('rename'),
    rm: wrap('rm'),
    cp: wrap('cp'),
    writeFile: wrap('writeFile'),
    readFile: wrap('readFile'),
  }
})

// node:fs 同步面部分桩：existsSync 按「路径含子串」标记命中（用于制造安装临时路径已被占用的
// 竞态形态——临时名带随机 uuid，无法在磁盘上预置同名条目），未标记一律委托真实实现
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const guardSync = <T extends (...args: never[]) => unknown>(fn: T) => ((target: Parameters<T>[0], ...rest: unknown[]) => {
    if (ctl.lstatSyncThrows !== null && String(target).includes(ctl.lstatSyncThrows)) {
      throw errno('EIO', `模拟同步 lstat 故障: ${String(target)}`)
    }
    return (fn as unknown as (...a: unknown[]) => unknown)(target, ...rest)
  }) as unknown as T
  return {
    ...actual,
    default: actual,
    existsSync: (target: Parameters<typeof actual.existsSync>[0]) => {
      if (ctl.existsHit !== null && String(target).includes(ctl.existsHit)) return true
      return actual.existsSync(target)
    },
    lstatSync: guardSync(actual.lstatSync),
  }
})

// 出厂捆绑 fixture：INKMIND_DEFAULTS_DIR 指向受控临时捆绑目录（空出厂绑定，
// 服务绑定回退语义；每文件隔离模块注册表 + afterAll 还原，不泄漏到其他文件）
const bundleDir = await mkdtemp(join(tmpdir(), 'inkmind-bundle-extra2-'))
await mkdir(join(bundleDir, 'agents'), { recursive: true })
await writeFile(join(bundleDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: {} }), 'utf-8')
process.env.INKMIND_DEFAULTS_DIR = bundleDir

// ============================================================
// 测试辅助
// ============================================================
let workDir: string
let agentDir: string
let skillsDir: string
let warnSpy: MockInstance

async function writeSkill(dir: string, id: string, name = id, instruction = `指令内容 ${id}`, extraManifest: Record<string, unknown> = {}) {
  const skillDir = join(dir, id)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id, name, description: `${name} 描述`, version: '1.0.0', ...extraManifest }), 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), instruction, 'utf-8')
}

/** 写入清单 id 与目录名不同的目录形态技能（resolveSkillDir / uninstallSkill 的按清单 id 补查场景） */
async function writeSkillWithManifestId(dir: string, folder: string, manifestId: string) {
  const skillDir = join(dir, folder)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id: manifestId, name: folder, description: '清单 id 与目录名不同' }), 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), `指令 ${manifestId}`, 'utf-8')
}

/** 构造 skills 路径被普通文件占用的 agentDir：readdir 必以 ENOTDIR（非 ENOENT）失败 */
async function makeSkillsPathFile(): Promise<string> {
  const dir = join(workDir, `file-agent-${Math.random().toString(36).slice(2)}`)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, C().paths.skillsDir), '我是一个普通文件', 'utf-8')
  return dir
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-skills-extra2-'))
  agentDir = join(workDir, '.inkmind')
  skillsDir = join(agentDir, C().paths.skillsDir)
  await mkdir(skillsDir, { recursive: true })
  ctl.existsHit = null
  ctl.lstatSyncThrows = null
  // 错误路径普遍带 console.warn 留痕：静音避免污染测试输出（行为经返回值与磁盘状态断言）
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  warnSpy.mockRestore()
  rules.length = 0
  await rmWithRetry(workDir)
})

afterAll(async () => {
  // 还原进程环境并清理 fixture：同一 worker 中后续文件仍需按 env 解析真实捆绑目录
  delete process.env.INKMIND_DEFAULTS_DIR
  await rmWithRetry(bundleDir)
})

// ============================================================
// resolveSkillDir：技能包目录定位
// ============================================================
describe('resolveSkillDir', () => {
  it('无效技能 ID 直接返回 null', async () => {
    expect(await resolveSkillDir(agentDir, 'bad@id')).toBeNull()
  })

  it('目录形态命中直接路径返回绝对路径', async () => {
    await writeSkill(skillsDir, 'alpha')
    expect(await resolveSkillDir(agentDir, 'alpha')).toBe(join(skillsDir, 'alpha'))
  })

  it('未安装技能返回 null', async () => {
    expect(await resolveSkillDir(agentDir, 'ghost')).toBeNull()
  })

  it('单文件 .md 形态返回 null（无脚本目录可定位）', async () => {
    await writeFile(join(skillsDir, 'solo.md'), '单文件指令', 'utf-8')
    expect(await resolveSkillDir(agentDir, 'solo')).toBeNull()
  })

  it('候选路径为普通文件时落入清单扫描并返回 null', async () => {
    // 与 id 同名的普通文件：stat 成功但非目录，不得当作技能包目录返回
    await writeFile(join(skillsDir, 'plainfile'), '不是目录', 'utf-8')
    expect(await resolveSkillDir(agentDir, 'plainfile')).toBeNull()
  })

  it('扫描跳过混合条目并按清单 id 定位目录', async () => {
    // 杂项文件（非目录短路）、无效名目录（ID 校验短路）、无清单目录（readJson 缺省 {} 不匹配）
    // 均不中断扫描；清单 id 与目录名不同时以清单 id 命中
    await writeFile(join(skillsDir, 'notes.txt'), '杂项', 'utf-8')
    await mkdir(join(skillsDir, 'bad@dir'), { recursive: true })
    await mkdir(join(skillsDir, 'plain-dir'), { recursive: true })
    await writeSkillWithManifestId(skillsDir, 'wrong-id', 'other')

    expect(await resolveSkillDir(agentDir, 'target-miss')).toBeNull()
    expect(await resolveSkillDir(agentDir, 'other')).toBe(join(skillsDir, 'wrong-id'))
  })

  it('skills 目录缺失时返回 null 且不留痕（常态缺失）', async () => {
    expect(await resolveSkillDir(join(workDir, 'no-agent'), 'alpha')).toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('skills 路径被普通文件占用时返回 null 并留痕', async () => {
    const fileAgent = await makeSkillsPathFile()
    expect(await resolveSkillDir(fileAgent, 'alpha')).toBeNull()
    expect(warnSpy).toHaveBeenCalled()
  })

  it('扫描中不可读条目留痕跳过并继续定位后续条目', async () => {
    await mkdir(join(skillsDir, 'boom-entry'), { recursive: true })
    await writeSkillWithManifestId(skillsDir, 'ok-dir', 'seek-id')
    // 模拟残留条目 stat 失败（句柄占用/权限漂移）：留痕后跳过，不中断扫描
    rules.push({
      method: 'stat',
      match: args => String(args[0]) === join(skillsDir, 'boom-entry'),
      error: errno('EPERM'),
      once: true,
    })

    expect(await resolveSkillDir(agentDir, 'seek-id')).toBe(join(skillsDir, 'ok-dir'))
    expect(warnSpy).toHaveBeenCalled()
  })
})

// ============================================================
// listSkillFiles 补充：非 ENOENT 故障与清单 author 字段
// ============================================================
describe('listSkillFiles 补充', () => {
  it('skills 路径被普通文件占用时返回空列表并留痕', async () => {
    const fileAgent = await makeSkillsPathFile()
    // 非 ENOENT 故障（ENOTDIR）留痕后按空列表处理，不向调用方抛错
    expect(await listSkillFiles(fileAgent)).toEqual([])
    expect(warnSpy).toHaveBeenCalled()
  })

  it('清单 author 字符串字段生效', async () => {
    await writeSkill(skillsDir, 'authored', '有作者', '指令', { author: '某人' })
    const [skill] = await listSkillFiles(agentDir)
    expect(skill.author).toBe('某人')
  })
})

// ============================================================
// 安装残留自愈与回收目录滚动清理
// ============================================================
describe('安装残留自愈与回收目录滚动清理', () => {
  it('.tmp- 精确名条目不贡献备份基名但仍移入回收目录', async () => {
    // 崩溃残留退化形态：.tmp- 前缀后无 id，空基名不得参与 .bak- 条目匹配
    await mkdir(join(skillsDir, '.tmp-'), { recursive: true })
    const source = join(workDir, 'src-tmpdash')
    await writeSkill(source, 'ok-a', '技能A')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-a'])

    const entries = await readdir(skillsDir)
    expect(entries).not.toContain('.tmp-')
    const trash = entries.filter(n => n.startsWith('.trash-'))
    expect(trash).toHaveLength(1)
    expect(await readdir(join(skillsDir, trash[0]))).toEqual(['.tmp-'])
  })

  it('超出保留上限的回收目录滚动删除最旧者（上限为模块常量 3）', async () => {
    // 目录名字典序即时间序：4 个回收目录保留最近 3 个，最旧的 .trash-1 被递归删除
    for (const n of ['.trash-1', '.trash-2', '.trash-3', '.trash-4']) {
      await mkdir(join(skillsDir, n), { recursive: true })
    }
    const source = join(workDir, 'src-trash')
    await writeSkill(source, 'ok-b', '技能B')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-b'])

    const entries = await readdir(skillsDir)
    expect(entries).not.toContain('.trash-1')
    expect(entries.filter(n => n.startsWith('.trash-')).sort()).toEqual(['.trash-2', '.trash-3', '.trash-4'])
  })


  it('本轮新建回收目录并入保留上限计数：稳态磁盘滞留不超 limit', async () => {
    // 差一回归：trashDirs 若只基于创建前快照计数，已有 limit 个旧目录 + 本轮残留清理新建 1 个
    // = 磁盘滞留 limit+1；修复后新目录参与 slice 计算（时间戳最新不会被误删），最旧目录被挤出
    const limit = C().limits.skillTrashRetentionLimit
    for (let i = 1; i <= limit; i++) {
      await mkdir(join(skillsDir, `.trash-${i}`), { recursive: true })
    }
    await mkdir(join(skillsDir, '.tmp-stale'), { recursive: true })
    const source = join(workDir, 'src-trash-steady')
    await writeSkill(source, 'ok-f', '技能F')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-f'])

    const entries = await readdir(skillsDir)
    expect(entries).not.toContain('.tmp-stale')
    const trash = entries.filter(n => /^\.trash-\d+$/.test(n)).sort()
    // 稳态：回收目录总数恰为保留上限；最旧的 .trash-1 被挤出，本轮新建目录（时间戳最新）保留
    expect(trash).toHaveLength(limit)
    expect(trash).not.toContain('.trash-1')
    expect(trash.some(n => Number(n.slice('.trash-'.length)) > limit)).toBe(true)
  })

  it('回收目录创建失败时残留条目原地保留且安装不受影响', async () => {
    await mkdir(join(skillsDir, '.tmp-stale'), { recursive: true })
    const source = join(workDir, 'src-stale-fail')
    await writeSkill(source, 'ok-c', '技能C')
    // 回收目录创建失败（如磁盘满）：本轮跳过移入（不向不存在的目录 rename），残留原地保留并留痕
    rules.push({
      method: 'mkdir',
      match: args => String(args[0]).includes('.trash-'),
      error: errno('ENOSPC'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-c'])

    const entries = await readdir(skillsDir)
    expect(entries).toContain('.tmp-stale') // 残留原地保留，等待下次安装再自愈
    expect(entries.filter(n => n.startsWith('.trash-'))).toEqual([])
    expect(entries).toContain('ok-c')
  })

  it('移入回收目录 rename 失败：该条残留原地保留并留痕，其余残留照常移走', async () => {
    await mkdir(join(skillsDir, '.tmp-stale-a'), { recursive: true })
    await mkdir(join(skillsDir, '.tmp-stale-b'), { recursive: true })
    const source = join(workDir, 'src-stale-rename-fail')
    await writeSkill(source, 'ok-r', '技能R')
    rules.push({
      method: 'rename',
      match: args => String(args[0]).endsWith('.tmp-stale-a') && String(args[1]).includes('.trash-'),
      error: errno('EBUSY'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-r'])

    const entries = await readdir(skillsDir)
    expect(entries).toContain('.tmp-stale-a') // 单条失败：原地保留，下次触发再试
    expect(entries).not.toContain('.tmp-stale-b') // 其余残留不受牵连
    const trash = entries.filter(n => n.startsWith('.trash-'))
    expect(trash).toHaveLength(1)
    expect(await readdir(join(skillsDir, trash[0]!))).toEqual(['.tmp-stale-b'])
  })

  it('过期回收目录删除失败静默跳过，不阻断安装', async () => {
    for (const n of ['.trash-1', '.trash-2', '.trash-3', '.trash-4']) {
      await mkdir(join(skillsDir, n), { recursive: true })
    }
    const source = join(workDir, 'src-trash-fail')
    await writeSkill(source, 'ok-d', '技能D')
    rules.push({
      method: 'rm',
      match: args => String(args[0]) === join(skillsDir, '.trash-1'),
      error: errno('EBUSY'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-d'])
    // 删除失败保留原地（下次触发再试），其余保留窗口不受影响
    expect(await readdir(skillsDir)).toContain('.trash-1')
  })

  it('skills 目录读取失败时跳过残留自愈，安装不受影响', async () => {
    await mkdir(join(skillsDir, '.tmp-unreadable'), { recursive: true })
    const source = join(workDir, 'src-readdir-fail')
    await writeSkill(source, 'ok-e', '技能E')
    // 安装入口的 skills 目录枚举失败一次：自愈扫描退化为空列表，不阻断安装
    rules.push({
      method: 'readdir',
      match: args => String(args[0]) === skillsDir,
      error: errno('EACCES'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-e'])
    const entries = await readdir(skillsDir)
    expect(entries).toContain('.tmp-unreadable')
    expect(entries).toContain('ok-e')
  })
})

// ============================================================
// 安装源条目过滤
// ============================================================
describe('安装源条目过滤', () => {
  it('源目录杂项文件与无 SKILL.md 目录静默跳过', async () => {
    const source = join(workDir, 'src-misc')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'notes.txt'), '杂项文件', 'utf-8')
    await mkdir(join(source, 'bare-folder'), { recursive: true }) // 无 SKILL.md 的目录
    await writeSkill(source, 'ok-f', '技能F')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-f'])
    // 普通杂项不产生 skipped 记录（与「名称无效 / 缺指令文件」的可诊断跳过相区分）
    expect(result.skipped).toEqual([])
  })
})

// ============================================================
// 安装 cp 失败：best-effort 记入 skipped，不丢弃同批其余安装
// ============================================================
describe('安装 cp 失败', () => {
  it('cp 失败（Error）记入 skipped，临时目录清理失败也不抛出', async () => {
    const source = join(workDir, 'src-cp-fail')
    await writeSkill(source, 'boom', '炸技能')
    await writeSkill(source, 'fine', '好技能')
    const tmpPrefix = join(skillsDir, '.tmp-boom-')
    rules.push({ method: 'cp', match: args => String(args[1]).startsWith(tmpPrefix), error: new Error('源文件不可读') })
    // 临时目录清理 rm 也失败：被静默吞掉，不升级为整体失败（本路径下仅失败清理这一次 rm）
    rules.push({ method: 'rm', match: args => String(args[0]).startsWith(tmpPrefix), error: errno('EBUSY') })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['fine'])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].name).toBe('boom')
    // Error 形态：原因携带 e.message
    expect(result.skipped[0].reason).toContain('源文件不可读')
    // cp 失败发生在落盘前：临时目录从未建成，skills 下无 .tmp-boom- 前缀残留
    expect((await readdir(skillsDir)).some(name => name.startsWith('.tmp-boom-'))).toBe(false)
  })

  it('cp 失败（非 Error）原因退化为字符串形态', async () => {
    const source = join(workDir, 'src-cp-str')
    await writeSkill(source, 'weirdcp', '怪技能')
    rules.push({
      method: 'cp',
      match: args => String(args[1]).startsWith(join(skillsDir, '.tmp-weirdcp-')),
      error: '字符串故障',
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toEqual([])
    // 非 Error 形态：原因经 String(e) 兜底，不抛 TypeError
    expect(result.skipped[0].reason).toContain('字符串故障')
  })
})

// ============================================================
// 安装 rename 失败：回滚语义（旧版本不丢失）
// ============================================================
describe('安装 rename 失败与回滚', () => {
  it('覆盖安装新版本就位失败时回滚恢复旧版本', async () => {
    await writeSkill(skillsDir, 'roll', '旧名字', '旧指令')
    const source = join(workDir, 'src-roll')
    await writeSkill(source, 'roll', '新名字', '新指令')
    const target = join(skillsDir, 'roll')
    // 备份已建立、新版本就位 rename 失败：须回滚（清目标 + 恢复备份 + 清临时）
    rules.push({
      method: 'rename',
      match: args => String(args[0]).startsWith(join(skillsDir, '.tmp-roll-')) && String(args[1]) === target,
      error: new Error('就位失败'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].reason).toContain('就位失败')
    // 回滚语义：旧版本原样恢复，备份与临时目录无残留
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('旧指令')
    expect(await readdir(skillsDir)).toEqual(['roll'])
  })

  it('回滚清理也失败时备份与临时条目保留待下次自愈', async () => {
    await writeSkill(skillsDir, 'roll2', '旧名字', '旧指令')
    const source = join(workDir, 'src-roll2')
    await writeSkill(source, 'roll2', '新名字', '新指令')
    const target = join(skillsDir, 'roll2')
    const tmpPrefix = join(skillsDir, '.tmp-roll2-')
    rules.push({ method: 'rename', match: args => String(args[0]).startsWith(tmpPrefix) && String(args[1]) === target, error: new Error('就位失败'), once: true })
    // 回滚三连失败：目标清理、备份恢复、临时清理均被静默吞掉（数据保留在备份目录中可找回）
    rules.push({ method: 'rm', match: args => String(args[0]) === target, error: errno('EBUSY'), once: true })
    rules.push({ method: 'rename', match: args => String(args[0]).startsWith(`${target}.bak-`) && String(args[1]) === target, error: errno('EBUSY'), once: true })
    rules.push({ method: 'rm', match: args => String(args[0]).startsWith(tmpPrefix), error: errno('EBUSY') })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toEqual([])
    expect(result.skipped).toHaveLength(1)
    // 降级状态：旧版本保留在 .bak-<uuid> 备份中（未丢失），.tmp-roll2-<uuid> 残留待下次安装自愈
    const entries = await readdir(skillsDir)
    expect(entries.some(n => n.startsWith('roll2.bak-'))).toBe(true)
    expect(entries.some(n => n.startsWith('.tmp-roll2-'))).toBe(true)
    expect(entries).not.toContain('roll2')
  })

  it('备份重命名失败时旧版本原地保留', async () => {
    await writeSkill(skillsDir, 'keepold', '旧名字', '旧指令')
    const source = join(workDir, 'src-keepold')
    await writeSkill(source, 'keepold', '新名字', '新指令')
    const target = join(skillsDir, 'keepold')
    rules.push({
      method: 'rename',
      match: args => String(args[0]) === target && String(args[1]).includes('.bak-'),
      error: new Error('备份失败'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.skipped[0].reason).toContain('备份失败')
    // 备份未建立时不得删除旧版本（回滚守卫）：目标完好、临时目录已清理
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('旧指令')
    expect(await readdir(skillsDir)).toEqual(['keepold'])
  })

  it('全新安装就位失败（非 Error）无目标与临时残留', async () => {
    const source = join(workDir, 'src-fresh')
    await writeSkill(source, 'fresh', '新技能')
    const target = join(skillsDir, 'fresh')
    rules.push({
      method: 'rename',
      match: args => String(args[0]).startsWith(join(skillsDir, '.tmp-fresh-')) && String(args[1]) === target,
      error: '字符串就位故障',
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toEqual([])
    // 无既有版本（hadExisting=false）：跳过回滚直接清理临时目录；原因经 String(e) 兜底
    expect(result.skipped[0].reason).toContain('字符串就位故障')
    expect(await readdir(skillsDir)).toEqual([])
  })
})

// ============================================================
// 安装成功路径的清理失败（best-effort，不回滚安装结果）
// ============================================================
describe('安装成功路径清理失败', () => {
  it('覆盖成功后旧备份删除失败：安装成功并记入 warnings（保留备份待下次清理）', async () => {
    await writeSkill(skillsDir, 'ovl', '旧名字', '旧指令')
    const source = join(workDir, 'src-ovl')
    await writeSkill(source, 'ovl', '新名字', '新指令')
    rules.push({
      method: 'rm',
      match: args => String(args[0]).startsWith(`${join(skillsDir, 'ovl')}.bak-`),
      error: errno('EBUSY'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ovl'])
    expect(result.skipped).toEqual([])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0].reason).toContain('旧包备份清理失败')
    // 新版本已就位；备份删除失败保留原地（属下次安装的残留自愈范围）
    expect(await readFile(join(skillsDir, 'ovl', 'SKILL.md'), 'utf-8')).toBe('新指令')
    const entries = await readdir(skillsDir)
    expect(entries.some(n => n.startsWith('ovl.bak-'))).toBe(true)
  })

  it('跨形态旧包清理失败时显式报告 skipped，安装结果不回滚', async () => {
    // 跨形态残留先移入唯一备份 <other>.bak-<uuid> 再删除：删除失败时保留备份并记 skipped，
    // 禁止静默成功（数据仍在备份中可找回）
    await writeFile(join(skillsDir, 'faildual.md'), '旧单文件指令', 'utf-8')
    const source = join(workDir, 'src-faildual')
    await writeSkill(source, 'faildual', '目录技能', '新目录指令')
    rules.push({
      method: 'rm',
      match: args => String(args[0]).startsWith(join(skillsDir, 'faildual.md.bak-')),
      error: errno('EBUSY'),
      once: true,
    })

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['faildual'])
    // 技能目录形态已就位并生效；旧单文件备份清理失败只记 warning（不能同时报 skipped 自相矛盾）
    expect(result.skipped).toEqual([])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0].reason).toContain('跨形态旧包清理失败')
    // 目录形态已就位且不回滚；旧单文件以备份形态留存
    const entries = await readdir(skillsDir)
    expect(entries).toContain('faildual')
    expect(entries).not.toContain('faildual.md')
    expect(entries.some(n => n.startsWith('faildual.md.bak-'))).toBe(true)
  })
})

// ============================================================
// 跨形态残留清理（双向）
// ============================================================
describe('跨形态残留清理', () => {
  it('目录形态安装清理同 id 单文件残留', async () => {
    await writeFile(join(skillsDir, 'dual.md'), '旧单文件指令', 'utf-8')
    const source = join(workDir, 'src-dual')
    await writeSkill(source, 'dual', '目录技能', '新目录指令')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['dual'])
    // 同 id 仅存目录形态：枚举不再出现重复条目
    expect(await readdir(skillsDir)).toEqual(['dual'])
    expect(await listSkillFiles(agentDir)).toHaveLength(1)
  })

  it('单文件安装清理同 id 目录残留', async () => {
    await writeSkill(skillsDir, 'dual2', '旧目录', '旧目录指令')
    const source = join(workDir, 'src-dual2')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'dual2.md'), '新单文件指令', 'utf-8')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['dual2'])
    // 同 id 仅存单文件形态
    expect(await readdir(skillsDir)).toEqual(['dual2.md'])
    expect(await listSkillFiles(agentDir)).toHaveLength(1)
  })
})

// ============================================================
// uninstallSkill 补充
// ============================================================
describe('uninstallSkill 补充', () => {
  it('清单 id 与目录名不同时按清单 id 定位卸载并清理绑定引用', async () => {
    await writeSkillWithManifestId(skillsDir, 'folder-u', 'manifest-u')
    await saveSkillBindings(agentDir, { 'novel-writer': ['manifest-u', 'other'] })

    await uninstallSkill(agentDir, 'manifest-u')

    // list 报告的 id（清单 id）总能卸载到实际目录（目录名不同也能定位）
    expect(await readdir(skillsDir)).not.toContain('folder-u')
    expect((await loadSkillBindings(agentDir))['novel-writer']).toEqual(['other'])
  })

  it('同 id 目录与单文件双形态并存时一并删除', async () => {
    // 跨形态安装的历史残留可能同时存在 <id>/ 与 <id>.md：卸载须两形态独立探测删除
    await writeSkill(skillsDir, 'twin', '目录版')
    await writeFile(join(skillsDir, 'twin.md'), '单文件版', 'utf-8')

    await uninstallSkill(agentDir, 'twin')
    expect(await readdir(skillsDir)).toEqual([])
  })
})

// ============================================================
// 技能脚本声明：清单解析 fail-closed + 出厂捆绑隐式合成
// ============================================================
describe('parseSkillScriptDeclarations fail-closed', () => {
  it('非对象顶层与无声明源均按「未声明」处理', () => {
    for (const manifest of [null, undefined, [], 'x', 42]) {
      expect(parseSkillScriptDeclarations(manifest)).toEqual({ declarations: [], present: false, invalid: false })
    }
    expect(parseSkillScriptDeclarations({ id: 'a' })).toEqual({ declarations: [], present: false, invalid: false })
  })

  it('声明源显式 null / 非数组非对象形态一律 invalid（不按「无声明」放行）', () => {
    for (const value of [null, true, 7, 'scripts/a.mjs']) {
      const parsed = parseSkillScriptDeclarations({ scripts: value })
      expect(parsed.present).toBe(true)
      expect(parsed.invalid).toBe(true)
      expect(parsed.declarations).toEqual([])
    }
  })

  it('脚本路径越界拒绝：绝对路径、盘符、.. 段、NUL', () => {
    for (const script of ['/etc/passwd', 'C:/Windows/system32/x.mjs', 'scripts/../../evil.mjs', 'scripts/a\0.mjs', '']) {
      expect(parseSkillScriptDeclarations({ scripts: [script] }).invalid, script).toBe(true)
    }
  })

  it('同路径重复声明：完全一致幂等，冲突 fail-closed', () => {
    // 同一路径在两个同义声明源中给出完全一致的规范 → 幂等合并（先到者保留）
    const same = parseSkillScriptDeclarations({
      scripts: { 'scripts/a.mjs': { positionals: true } },
      scriptArgs: { 'scripts/a.mjs': { positionals: true } },
    })
    expect(same.invalid).toBe(false)
    expect(same.declarations).toEqual([{ path: 'scripts/a.mjs', pathArgs: { positionals: true } }])

    // 同一路径给出互斥的路径参数约束（有无 pathArgs 不等价）→ fail-closed，已解析声明不被覆盖
    const conflict = parseSkillScriptDeclarations({
      scripts: ['scripts/a.mjs'],
      scriptArgs: { 'scripts/a.mjs': { positionals: true } },
    })
    expect(conflict.invalid).toBe(true)
    expect(conflict.declarations).toEqual([{ path: 'scripts/a.mjs' }])
  })

  it('commands 命令表与选项 arity 表的危险键拒绝，合法命令表以零原型承载', () => {
    // 危险键须经 JSON 自有键构造：对象字面量会把 __proto__ 写成原型设置，绕开 Object.entries 枚举
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const dangerousCommand = parseSkillScriptDeclarations({
        scripts: { 'scripts/a.mjs': { commands: JSON.parse(`{"${key}":{"positionals":true}}`) } },
      })
      expect(dangerousCommand.invalid, key).toBe(true)
    }
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const dangerousArity = parseSkillScriptDeclarations({
        scripts: { 'scripts/a.mjs': { pathOptionArity: JSON.parse(`{"${key}":1}`) } },
      })
      expect(dangerousArity.invalid, key).toBe(true)
    }

    const ok = parseSkillScriptDeclarations({
      scripts: { 'scripts/a.mjs': { commands: { run: { positionals: true } } } },
    })
    expect(ok.invalid).toBe(false)
    const commands = (ok.declarations[0].pathArgs as SkillScriptPathSpec).commands as Record<string, unknown>
    expect(Object.getPrototypeOf(commands)).toBeNull()
    expect(commands.run).toEqual({ positionals: true })
  })

  it('commands 与同级 positionals 共存：两者都保留（早返回会丢掉同级声明面）', () => {
    // 回归缺陷：{ positionals: true, commands: { split: {...} } } 早返回 { commands }，
    // 同级 positionals 被丢弃——「无子命令时全部位置参数是路径」这条声明随之消失，
    // 未给子命令的调用形态整条逃过路径裁决（静默失守，非可见报错）。
    const parsed = parseSkillScriptDeclarations({
      scripts: { 'scripts/a.mjs': { pathArgs: { positionals: true, commands: { split: { positionals: true } } } } },
    })
    expect(parsed.invalid).toBe(false)
    const spec = parsed.declarations[0].pathArgs as SkillScriptPathSpec
    expect(spec.positionals).toBe(true)
    expect(spec.commands?.split).toEqual({ positionals: true })
  })

  it('commands 与同级 indices / pathOptions 共存：三者都保留', () => {
    const parsed = parseSkillScriptDeclarations({
      scripts: { 'scripts/a.mjs': { pathArgs: { indices: [0, 2], pathOptions: ['--out'], commands: { run: { indices: [1] } } } } },
    })
    expect(parsed.invalid).toBe(false)
    const spec = parsed.declarations[0].pathArgs as SkillScriptPathSpec
    expect(spec.indices).toEqual([0, 2])
    expect(spec.pathOptions).toEqual(['--out'])
    expect(spec.commands?.run).toEqual({ indices: [1] })
  })

  it('选项名非 - 前缀、arity 非正安全整数一律 invalid', () => {
    expect(parseSkillScriptDeclarations({ scripts: { 'scripts/a.mjs': { pathOptions: ['src'] } } }).invalid).toBe(true)
    expect(parseSkillScriptDeclarations({ scripts: { 'scripts/a.mjs': { pathOptionArity: { '-x': 0 } } } }).invalid).toBe(true)
    expect(parseSkillScriptDeclarations({ scripts: { 'scripts/a.mjs': { pathOptionArity: { '-x': 1.5 } } } }).invalid).toBe(true)
  })
})

describe('readSkillScriptPolicySync', () => {
  it('清单无 scripts 声明时 fail-closed（包内 scripts/ 不参与合成）', async () => {
    const skillDir = join(skillsDir, 'third-party')
    await mkdir(join(skillDir, 'scripts'), { recursive: true })
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id: 'third-party', name: '第三方包' }), 'utf-8')
    await writeFile(join(skillDir, 'scripts', 'run.mjs'), 'console.log(1)', 'utf-8')

    expect(readSkillScriptPolicySync(skillDir)).toEqual({
      skillId: 'third-party',
      skillDir,
      declarations: [],
      declared: false,
      invalid: false,
    })
  })

  it('清单显式声明优先：存在 scripts 键时不合成包内其它脚本', async () => {
    const bundled = join(bundleDir, C().paths.skillsDir, 'declared-skill')
    await mkdir(join(bundled, 'scripts'), { recursive: true })
    await writeFile(join(bundled, 'skill.json'), JSON.stringify({ id: 'declared-skill', scripts: ['scripts/declared.mjs'] }), 'utf-8')
    await writeFile(join(bundled, 'scripts', 'declared.mjs'), 'console.log(1)', 'utf-8')
    await writeFile(join(bundled, 'scripts', 'tool.mjs'), 'console.log(2)', 'utf-8')

    const policy = readSkillScriptPolicySync(bundled)
    expect(policy.declared).toBe(true)
    expect(policy.declarations).toEqual([{ path: 'scripts/declared.mjs' }])
  })

  it('skill.json 损坏或顶层非对象：declared=true + invalid=true（fail-closed）', async () => {
    const broken = join(skillsDir, 'broken-manifest')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'skill.json'), '{ 不是 JSON', 'utf-8')
    const brokenPolicy = readSkillScriptPolicySync(broken)
    expect(brokenPolicy).toMatchObject({ skillId: 'broken-manifest', declared: true, invalid: true })
    expect(brokenPolicy.declarations).toEqual([])

    const arrayTop = join(skillsDir, 'array-manifest')
    await mkdir(arrayTop, { recursive: true })
    await writeFile(join(arrayTop, 'skill.json'), '[]', 'utf-8')
    expect(readSkillScriptPolicySync(arrayTop)).toMatchObject({ declared: true, invalid: true })
  })

  it('无 skill.json 的包：未声明且非无效（通用单文件/纯 SKILL.md 技能）', async () => {
    const bare = join(skillsDir, 'bare-skill')
    await mkdir(join(bare, 'scripts'), { recursive: true })
    await writeFile(join(bare, 'scripts', 'run.mjs'), 'console.log(1)', 'utf-8')

    expect(readSkillScriptPolicySync(bare)).toEqual({
      skillId: 'bare-skill',
      skillDir: bare,
      declarations: [],
      declared: false,
      invalid: false,
    })
  })

  it('技能目录不存在：未声明 + 无效（fail-closed）', () => {
    expect(readSkillScriptPolicySync(join(skillsDir, 'no-such-skill'))).toMatchObject({
      declared: false,
      invalid: true,
    })
  })
})

// ============================================================
// 枚举 / 安装 / 定位的链接拒绝（canonical 围栏 + lstat 逐段复核）
// ============================================================
describe('技能树链接拒绝', () => {
  /** 目录型链接：junction 在 Windows 无需特权即可创建，且 lstat 报告为符号链接 */
  function linkDir(target: string, linkPath: string): void {
    symlinkSync(target, linkPath, 'junction')
  }

  it('枚举跳过链接型技能目录，同目录下的真实技能照常可见', async () => {
    await writeSkill(skillsDir, 'plain-skill', '真实技能')
    await writeSkill(workDir, 'linked-skill', '链接技能')
    linkDir(join(workDir, 'linked-skill'), join(skillsDir, 'linked-skill'))

    const skills = await listSkillFiles(agentDir)
    expect(skills.map(s => s.id)).toEqual(['plain-skill'])
  })

  it('resolveSkillDir 对链接型技能目录返回 null（清单补查同样跳过链接条目）', async () => {
    await writeSkill(workDir, 'linked-skill', '链接技能')
    linkDir(join(workDir, 'linked-skill'), join(skillsDir, 'linked-skill'))

    expect(await resolveSkillDir(agentDir, 'linked-skill')).toBeNull()
  })

  it('安装源树内含链接即整体拒绝（一个条目都不复制）', async () => {
    const source = join(workDir, 'src-with-link')
    await writeSkill(source, 'plain-skill', '真实技能')
    await writeSkill(workDir, 'linked-pkg', '链接技能')
    linkDir(join(workDir, 'linked-pkg'), join(source, 'linked-pkg'))

    await expect(installSkillsFromDirectory(agentDir, source)).rejects.toThrow('技能源包含链接，已拒绝')
    expect(await readdir(skillsDir)).toEqual([])
  })

  it('安装源仅含链接条目时同样在入口链接检查被拒（先于枚举，不落到「无可安装技能」）', async () => {
    const source = join(workDir, 'src-link-entry')
    await mkdir(source, { recursive: true })
    await writeSkill(workDir, 'linked-pkg', '链接技能')
    linkDir(join(workDir, 'linked-pkg'), join(source, 'linked-pkg'))

    // 入口 assertSkillTreeHasNoLinks 先行拒绝整棵源树：链接条目既不被复制，也不退化为空安装
    await expect(installSkillsFromDirectory(agentDir, source)).rejects.toThrow('技能源包含链接，已拒绝')
    expect(await readdir(skillsDir)).toEqual([])
  })

  it('安装源技能包内部（scripts/ 深层）的链接同样整体拒绝（逐段递归复核）', async () => {
    const source = join(workDir, 'src-nested-link')
    await writeSkill(source, 'plain-skill', '真实技能')
    const skillScripts = join(source, 'plain-skill', 'scripts')
    await mkdir(skillScripts, { recursive: true })
    await writeFile(join(skillScripts, 'run.mjs'), 'console.log(1)', 'utf-8')
    await writeSkill(workDir, 'linked-pkg', '链接技能')
    linkDir(join(workDir, 'linked-pkg'), join(skillScripts, 'linked-pkg'))

    await expect(installSkillsFromDirectory(agentDir, source)).rejects.toThrow('技能源包含链接，已拒绝')
    expect(await readdir(skillsDir)).toEqual([])
  })
})

// ============================================================
// 监听者异常隔离 / 自定义代理技能集 / 安装清理与卸载降级
// ============================================================
describe('技能变更监听者异常隔离', () => {
  it('抛错监听者不影响其余监听者，也不改变写操作结果', async () => {
    const calls: string[] = []
    const bad = onSkillsChanged(() => { throw new Error('监听者故障') })
    const good = onSkillsChanged(() => { calls.push('good') })
    try {
      await saveSkillBindings(agentDir, { 'novel-writer': ['alpha'] })

      expect(calls).toEqual(['good'])
      expect(warnSpy.mock.calls.some(call => String(call[0]).includes('技能变更监听者异常'))).toBe(true)
      // 绑定已落盘：监听者异常只留痕，不回滚已完成写操作
      expect((await loadSkillBindings(agentDir))['novel-writer']).toEqual(['alpha'])
    } finally {
      bad()
      good()
    }
  })
})

describe('resolveSkillsForAgent 自定义代理技能集', () => {
  it('技能集取注册记录内 skills，不读内置代理键面的 skill-bindings.json', async () => {
    await writeSkill(skillsDir, 'alpha')
    await writeSkill(skillsDir, 'beta')
    await saveCustomAgent(agentDir, {
      id: 'custom-writer',
      name: '自定义代理',
      instructions: '你是自定义代理。',
      skills: ['beta'],
    } as never)
    // 内置绑定把同一 id 指向 alpha：自定义代理的可见性真源是注册记录，不得被该键面影响
    await saveSkillBindings(agentDir, { 'custom-writer': ['alpha'] })

    expect((await resolveSkillsForAgent(agentDir, 'custom-writer')).map(skill => skill.id)).toEqual(['beta'])
  })

  it('内置代理未绑定任何技能：可见集为空（不回落为「全部可见」）', async () => {
    await writeSkill(skillsDir, 'unbound-skill')
    await saveSkillBindings(agentDir, { 'novel-writer': ['alpha'] })
    // writer 的绑定指向未安装技能 → 交集为空；未装技能不得因「无匹配」而被放行
    expect(await resolveSkillsForAgent(agentDir, 'novel-writer')).toEqual([])
  })

  it('读取代理工具绑定抛错：联网检索技能按不可见裁决（其余技能不受牵连）', async () => {
    await writeSkill(skillsDir, 'offline-skill')
    await saveSkillBindings(agentDir, { 'novel-writer': ['offline-skill', 'web-research'] })
    // 工具绑定表读取故障 → 无法证明该代理绑过联网工具：web-research 按不可见裁决，
    // 普通技能照常可见（不整条链路带崩）
    rules.push({
      method: 'readFile',
      match: args => String(args[0]).includes(C().paths.toolBindingsFile),
      error: errno('EIO'),
      once: true,
    })
    expect((await resolveSkillsForAgent(agentDir, 'novel-writer')).map(skill => skill.id)).toEqual(['offline-skill'])
  })
})

describe('安装临时路径唯一化', () => {
  it('陈旧 .tmp-<id>-<uuid> 残留不与本轮临时路径碰撞：安装成功且残留移入回收目录', async () => {
    // 临时目录名现含 randomUUID：上次崩溃窗口残留的 .tmp-<id>-<旧uuid> 与本轮路径恒不重合，
    // 不再需要（也不存在）安装前预清理；残留由安装入口的残留自愈移入回收目录
    await mkdir(join(skillsDir, '.tmp-tmpbusy-00000000-0000-4000-8000-000000000000'), { recursive: true })
    const source = join(workDir, 'src-tmpbusy')
    await writeSkill(source, 'tmpbusy', '临时占用技能')

    const result = await installSkillsFromDirectory(agentDir, source)

    expect(result.installed.map(s => s.id)).toEqual(['tmpbusy'])
    expect(result.skipped).toEqual([])
    expect(await readFile(join(skillsDir, 'tmpbusy', 'SKILL.md'), 'utf-8')).toBe('指令内容 tmpbusy')
    const entries = await readdir(skillsDir)
    expect(entries).not.toContain('.tmp-tmpbusy-00000000-0000-4000-8000-000000000000')
    expect(entries).toContain('tmpbusy')
    const trash = entries.filter(n => n.startsWith('.trash-'))
    expect(trash).toHaveLength(1)
    expect(await readdir(join(skillsDir, trash[0]))).toEqual(['.tmp-tmpbusy-00000000-0000-4000-8000-000000000000'])
  })
})

describe('卸载后绑定清理失败降级', () => {
  it('绑定写盘失败时卸载仍成功返回，绑定文件保留陈旧引用', async () => {
    await writeSkill(skillsDir, 'bindfail')
    await saveSkillBindings(agentDir, { 'novel-writer': ['bindfail', 'other'] })
    const bindingsDir = join(agentDir, C().paths.agentDir)
    rules.push({
      method: 'writeFile',
      match: args => dirname(String(args[0])) === bindingsDir && basename(String(args[0])).startsWith(C().paths.atomicWriteTmpPrefix),
      error: errno('EPERM'),
      once: true,
    })

    // 技能文件已删除不可回滚：绑定清理失败降级为警告留痕，卸载整体按成功返回
    await expect(uninstallSkill(agentDir, 'bindfail')).resolves.toBeUndefined()

    expect(await readdir(skillsDir)).toEqual([])
    expect((await loadSkillBindings(agentDir))['novel-writer']).toEqual(['bindfail', 'other'])
  })

  it('停用清单清理写盘失败：卸载仍成功返回，停用条目按原样留在清单里', async () => {
    // 技能处于显式关停态且未绑给任何代理 → 卸载只走「停用清单清理」这一次写盘，
    // 与上一例的绑定清理相互独立（两条降级路径各自留痕、各自不阻断卸载）
    await writeSkill(skillsDir, 'disfail')
    await setSkillDisabled(agentDir, 'disfail', true)
    expect(await loadDisabledSkills(agentDir)).toEqual(['disfail'])
    const bindingsDir = join(agentDir, C().paths.agentDir)
    rules.push({
      method: 'writeFile',
      match: args => dirname(String(args[0])) === bindingsDir && basename(String(args[0])).startsWith(C().paths.atomicWriteTmpPrefix),
      error: errno('EPERM'),
      once: true,
    })

    // 技能包已删除不可回滚：停用清单清理失败降级为警告留痕，卸载整体按成功返回
    await expect(uninstallSkill(agentDir, 'disfail')).resolves.toBeUndefined()

    expect(await readdir(skillsDir)).toEqual([])
    // 清理失败的直接后果：停用条目仍在清单里（下次重装仍按关停态起步，直到用户或下一次卸载重试）
    expect(await loadDisabledSkills(agentDir)).toEqual(['disfail'])
  })

  it('自定义代理技能引用清理写盘失败：卸载仍成功返回并留痕', async () => {
    await writeSkill(skillsDir, 'customfail')
    await saveCustomAgent(agentDir, {
      id: 'custom-skill-owner', name: '自定义代理', instructions: '你是自定义代理', domain: 'novel', skills: ['customfail'],
    } as never)
    const agentsDir = join(agentDir, C().paths.agentDir)
    rules.push({
      method: 'writeFile',
      match: args => dirname(String(args[0])) === agentsDir && basename(String(args[0])).startsWith(C().paths.atomicWriteTmpPrefix),
      error: errno('EPERM'),
      once: true,
    })
    await expect(uninstallSkill(agentDir, 'customfail')).resolves.toBeUndefined()
    expect(await readdir(skillsDir)).not.toContain('customfail')
  })
})

// ============================================================
// kebab-case 硬校验与变更通知
// ============================================================
describe('安装 kebab-case 硬校验', () => {
  it('合法名但非 kebab 的源目录跳过并记录原因，kebab 源照常安装', async () => {
    const source = join(workDir, 'src-kebab-gate')
    await writeSkill(source, 'My_Skill', '大写技能') // 路径安全但非 kebab，官方注册表不认
    await writeSkill(source, 'ok-kebab', '合法技能')

    const result = await installSkillsFromDirectory(agentDir, source)

    expect(result.installed.map(s => s.id)).toEqual(['ok-kebab'])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].name).toBe('My_Skill')
    expect(result.skipped[0].reason).toContain('kebab-case')
    expect(await readdir(skillsDir)).not.toContain('My_Skill')
  })
})

describe('onSkillsChanged 变更通知', () => {
  it('安装/卸载/绑定保存成功均触发，退订后静默', async () => {
    const calls: string[] = []
    const listener = () => { calls.push('x') }
    const unsubscribe = onSkillsChanged(listener)

    const source = join(workDir, 'src-notify')
    await writeSkill(source, 'notify-a', '通知技能')
    await installSkillsFromDirectory(agentDir, source)
    expect(calls).toHaveLength(1)

    await uninstallSkill(agentDir, 'notify-a')
    expect(calls).toHaveLength(2)

    await saveSkillBindings(agentDir, { 'novel-writer': ['notify-a'] })
    expect(calls).toHaveLength(3)

    unsubscribe()
    await installSkillsFromDirectory(agentDir, source)
    expect(calls).toHaveLength(3)
  })
})

// ============================================================
// 路径参数声明归一（normalizeScriptPathSpec 的各形态）与声明源解析
// ============================================================
describe('脚本路径参数声明归一（pathArgs 各形态）', () => {
  /** 取单条 scripts 对象声明的 pathArgs 归一结果（脚本路径 → 声明） */
  function specOf(pathArgs: unknown): SkillScriptPathSpec | number[] | undefined {
    const parsed = parseSkillScriptDeclarations({ scripts: { 'scripts/run.mjs': { pathArgs } } })
    expect(parsed.invalid).toBe(false)
    return parsed.declarations[0]?.pathArgs
  }

  it('参数对象数组：逐项按 type/kind/path 标记下标，全部标记即位置参数约束', () => {
    expect(specOf([{ type: 'path' }, { kind: 'path' }, { path: true }])).toEqual({ positionals: true })
  })

  it('全为 -- 选项名：按选项名清单放行（-- 后取值不参与围栏）', () => {
    expect(specOf(['--out', '--in'])).toEqual({ pathOptions: ['--out', '--in'] })
  })

  it('readPathOptions 与 pathOptions 互斥校验：同一选项不能既读又写', () => {
    const parsed = parseSkillScriptDeclarations({
      scripts: { 'scripts/run.mjs': { pathArgs: { pathOptions: ['--out'], readPathOptions: ['--in'] } } },
    })
    expect(parsed.invalid).toBe(false)
    expect(parsed.declarations[0]?.pathArgs).toMatchObject({ pathOptions: ['--out'], readPathOptions: ['--in'] })
    const clash = parseSkillScriptDeclarations({
      scripts: { 'scripts/run.mjs': { pathArgs: { pathOptions: ['--out'], readPathOptions: ['--out'] } } },
    })
    expect(clash.invalid).toBe(true)
  })

  it('readPathOptions 声明面非法形状一律 invalid（非选项名 / 与 scalar 重叠 / arity 越界）', () => {
    for (const pathArgs of [
      { readPathOptions: ['compare'] },
      { readPathOptions: ['--in'], scalarOptions: ['--in'] },
      { readPathOptions: ['--in'], readPathOptionArity: { '--out': 1 } },
      { readPathOptions: ['--in'], readPathOptionArity: 'x' },
    ]) {
      expect(parseSkillScriptDeclarations({ scripts: { 'scripts/run.mjs': { pathArgs } } }).invalid).toBe(true)
    }
  })

  it('旧式名称列表：采用位置参数约束', () => {
    expect(specOf(['正文/第一章.md', '正文/第二章.md'])).toEqual({ positionals: true })
  })

  it('下标数字数组：去重后按声明序归一（直接以数组形态承载 indices）', () => {
    expect(specOf([2, '0', 2])).toEqual([2, 0])
  })

  it('indices 声明混入非数字项（字符串名/布尔/对象）：整条声明按无效丢弃', () => {
    // indices 逐项按 argv 下标解析：无法解析成安全整数的项一律让整份声明 fail-closed，
    // 不得只丢坏项后把其余下标当真（半份围栏 = 模型以为没边界）
    for (const bad of ['第一章', true, { index: 1 }]) {
      const parsed = parseSkillScriptDeclarations({ scripts: { 'scripts/run.mjs': { pathArgs: { indices: [0, bad] } } } })
      expect(parsed.invalid, JSON.stringify(bad)).toBe(true)
      expect(parsed.declarations).toEqual([])
    }
  })

  it('index 单值非数字项：同样整条声明按无效丢弃（不下标键路径不受影响）', () => {
    const parsed = parseSkillScriptDeclarations({ scripts: { 'scripts/run.mjs': { pathArgs: { index: '末尾' } } } })
    expect(parsed.invalid).toBe(true)
    expect(parsed.declarations).toEqual([])
  })

  it('元素既非路径标记对象也非下标数字：无法判定即按无效拒绝', () => {
    const parsed = parseSkillScriptDeclarations({ scripts: { 'scripts/run.mjs': { pathArgs: [{ note: '形态不明' }] } } })
    expect(parsed.invalid).toBe(true)
    expect(parsed.declarations).toEqual([])
  })

  it('path 数字下标：归一为 indices 约束', () => {
    expect(specOf({ path: 1 })).toEqual({ indices: [1] })
  })

  it('嵌套同义键（args）：递归归一后原样采用', () => {
    expect(specOf({ args: true })).toEqual({ positionals: true })
  })

  it('数字键名对象：下标键按 1 基下标纳入 indices 约束', () => {
    expect(specOf({ '1': 'path' })).toEqual({ indices: [1] })
  })

  it('index 单值：纳入 indices 约束', () => {
    expect(specOf({ index: 2 })).toEqual({ indices: [2] })
  })

  it('空对象：明确表示本脚本无需路径围栏，普通参数全部保留', () => {
    expect(specOf({})).toEqual({})
  })

  it('pathOptionArity 声明了未列入 pathOptions 的选项名：按无效拒绝（围栏口径不自洽）', () => {
    // 声明 --in 是路径选项却不在 pathOptions 清单里：模型传 --in 时宿主无从判围栏
    const parsed = parseSkillScriptDeclarations({
      scripts: { 'scripts/run.mjs': { pathArgs: { pathOptions: ['--out'], pathOptionArity: { '--in': 1 } } } },
    })
    expect(parsed.invalid).toBe(true)
    expect(parsed.declarations).toEqual([])
  })

  it('scalarOptionArity 声明了未列入 scalarOptions 的选项名：按无效拒绝', () => {
    const parsed = parseSkillScriptDeclarations({
      scripts: { 'scripts/run.mjs': { pathArgs: { scalarOptions: ['--level'], scalarOptionArity: { '--mode': 1 } } } },
    })
    expect(parsed.invalid).toBe(true)
    expect(parsed.declarations).toEqual([])
  })

  it('scripts 数组形态含非记录元素：按无效拒绝该声明', () => {
    const parsed = parseSkillScriptDeclarations({ scripts: [1, 'scripts/ok.mjs'] })
    expect(parsed.invalid).toBe(true)
    // 同批形态合法的条目仍正常入库（逐条丢弃，不连坐）
    expect(parsed.declarations).toEqual([{ path: 'scripts/ok.mjs' }])
  })

  it('同一选项名同时列为路径与非路径：口径冲突按无效拒绝', () => {
    const parsed = parseSkillScriptDeclarations({
      scripts: { 'scripts/run.mjs': { pathArgs: { pathOptions: ['--out'], scalarOptions: ['--out'] } } },
    })
    expect(parsed.invalid).toBe(true)
    expect(parsed.declarations).toEqual([])
  })
})

// ============================================================
// 出厂捆绑技能的隐式脚本声明合成（factoryScriptDeclarations）
// ============================================================
describe('出厂捆绑技能的隐式脚本声明', () => {
  /** 在受控捆绑目录下建技能包，返回技能目录 */
  async function writeBundledSkill(id: string, withScriptsDir: boolean, entries: string[] = []): Promise<string> {
    const dir = join(bundleDir, C().paths.skillsDir, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'skill.json'), JSON.stringify({ id, name: id, description: '出厂技能' }), 'utf-8')
    await writeFile(join(dir, 'SKILL.md'), `出厂技能指令 ${id}`, 'utf-8')
    if (withScriptsDir) {
      await mkdir(join(dir, 'scripts'), { recursive: true })
      for (const entry of entries) await writeFile(join(dir, 'scripts', entry), '// 脚本', 'utf-8')
    }
    return dir
  }

  it('无 scripts 目录：按未声明处理（不合成任何声明）', async () => {
    const dir = await writeBundledSkill('bundled-no-scripts', false)
    try {
      const policy = readSkillScriptPolicySync(dir)
      expect(policy).toEqual({ skillId: 'bundled-no-scripts', skillDir: dir, declarations: [], declared: false, invalid: false })
    } finally {
      await rm(join(bundleDir, C().paths.skillsDir), { recursive: true, force: true })
    }
  })

  it('清单 pathArgs 深层嵌套至爆栈：按声明无效处理（不把异常抛给调用方）', async () => {
    const dir = await writeBundledSkill('bundled-deep-nest', false)
    // 恶意/手坏清单：pathArgs 逐层自我嵌套到超出调用栈深度，归一化必然抛异常。
    // 归一化无自带兜底，异常由技能策略读取层收口为「声明无效」——技能本身仍可枚举使用，
    // 只是其脚本路径围栏按 fail-closed 拒绝（模型拿不到路径授权）。
    const depth = 20000
    let nested = 'true'
    for (let i = 0; i < depth; i++) nested = `{"pathArgs":${nested}}`
    // 直接拼清单 JSON 文本（嵌套体本身即 JSON 片段，不能当字符串再序列化一层）
    await writeFile(
      join(dir, 'skill.json'),
      `{"id":"bundled-deep-nest","name":"深嵌套","scripts":{"scripts/run.mjs":${nested}}}`,
      'utf-8',
    )
    try {
      const policy = readSkillScriptPolicySync(dir)
      expect(policy.invalid).toBe(true)
      expect(policy.declarations).toEqual([])
      // 目录与指令文件均完好：技能包可读性不受单条坏声明影响
      expect(policy.skillId).toBe('bundled-deep-nest')
    } finally {
      await rm(join(bundleDir, C().paths.skillsDir), { recursive: true, force: true })
    }
  })
})

// ============================================================
// 技能树围栏：目录逃逸、重复 ID 隔离、源目录不可读
// ============================================================
describe('技能树围栏补边', () => {
  /** 目录型链接（Windows junction）：lstat 报告为符号链接，可无特权创建 */
  function linkDirTo(target: string, linkPath: string): void {
    symlinkSync(target, linkPath, 'junction')
  }

  it('技能目录为指向根外的链接：定位与卸载补查均跳过（不当作可定位技能）', async () => {
    const escaped = join(workDir, 'escaped-skill')
    await mkdir(escaped, { recursive: true })
    await writeFile(join(escaped, 'skill.json'), JSON.stringify({ id: 'escaped-skill', name: '逃逸技能', description: '根外' }), 'utf-8')
    await writeFile(join(escaped, 'SKILL.md'), '逃逸指令', 'utf-8')
    linkDirTo(escaped, join(skillsDir, 'escaped-skill'))
    try {
      // 枚举与定位两条路都不得把根外链接认作已安装技能
      expect(await listSkillFiles(agentDir)).toEqual([])
      expect(await resolveSkillDir(agentDir, 'escaped-skill')).toBeNull()
    } finally {
      await rm(join(skillsDir, 'escaped-skill'), { force: true })
    }
  })

  it('围栏判定自身故障（技能根不可解析）：按不落在根内处理，不定位任何技能', async () => {
    await writeSkill(skillsDir, 'probe-fence')
    // 技能根的同步围栏判定故障（如权限/IO 异常）：无法证明落在根内即不得定位
    ctl.lstatSyncThrows = skillsDir
    try {
      expect(await resolveSkillDir(agentDir, 'probe-fence')).toBeNull()
    } finally {
      ctl.lstatSyncThrows = null
    }
  })

  it('两个目录解析出同一清单 ID：整组隔离，不产出任何技能（不取先到者）', async () => {
    await writeSkillWithManifestId(skillsDir, 'dir-one', 'dup-skill')
    await writeSkillWithManifestId(skillsDir, 'dir-two', 'dup-skill')
    // 重复 ID 无法确定哪一份是用户所指的技能：整组隔离而非按顺序择一
    expect(await listSkillFiles(agentDir)).toEqual([])
  })

  it('安装源目录读取失败：按中文错误拒绝，不静默返回空安装结果', async () => {
    const source = join(workDir, 'src-unreadable')
    await mkdir(source, { recursive: true })
    await writeSkill(source, 'probe-skill')
    // 第 1 次 readdir 是安装前的技能树链接自检（须放行），第 2 次是安装入口的源条目枚举
    rules.push({
      method: 'readdir',
      match: args => String(args[0]) === source,
      error: errno('EACCES', '模拟源目录不可读'),
      skip: 1,
    })
    await expect(installSkillsFromDirectory(agentDir, source))
      .rejects.toThrow('无法读取所选目录，请确认技能包目录存在')
  })

  it('SKILL.md 探测 lstat 故障：按「缺少指令文件」跳过（探针吞错，不炸整批）', async () => {
    const source = join(workDir, 'src-skillmd-lstat')
    await mkdir(source, { recursive: true })
    await writeSkill(source, 'md-probe-fault')
    // 放行安装前的技能树链接自检，放行安装入口的 hasMd 探测，故障落在 readSkillFile 内的探测
    rules.push({
      method: 'lstat',
      match: args => String(args[0]).endsWith(join('md-probe-fault', 'SKILL.md')),
      error: errno('EIO', '模拟 SKILL.md 探测失败'),
      skip: 2,
      once: true,
    })
    const response = await installSkillsFromDirectory(agentDir, source)
    expect(response.installed).toEqual([])
    expect(response.skipped).toEqual([{ name: 'md-probe-fault', reason: '缺少 SKILL.md 指令文件或文件不可读' }])
  })

  it('skill.json 探测 lstat 故障：按清单不可读处理，技能仍以目录名兜底可安装', async () => {
    const source = join(workDir, 'src-manifest-lstat')
    await mkdir(source, { recursive: true })
    await writeSkill(source, 'manifest-probe-fault')
    // 放行安装前的技能树链接自检（第 1 次命中），故障落在 readSkillFile 内的清单探测
    rules.push({
      method: 'lstat',
      match: args => String(args[0]).endsWith(join('manifest-probe-fault', 'skill.json')),
      error: errno('EIO', '模拟 skill.json 探测失败'),
      skip: 1,
      once: true,
    })
    const response = await installSkillsFromDirectory(agentDir, source)
    // 清单读不到时 id 回落目录名：技能包本体完好，不该因此丢失整个技能
    expect(response.installed.map(skill => skill.id)).toEqual(['manifest-probe-fault'])
  })

  it('skill.json 内容损坏：按脚本声明无效处理，技能本体照常安装（坏字段不连坐）', async () => {
    const source = join(workDir, 'src-bad-manifest')
    await mkdir(source, { recursive: true })
    await writeSkill(source, 'bad-manifest')
    await writeFile(join(source, 'bad-manifest', 'skill.json'), '{ 这不是合法 JSON', 'utf-8')
    const response = await installSkillsFromDirectory(agentDir, source)
    // 清单坏掉只让脚本路径围栏 fail-closed：技能仍可安装可用
    expect(response.installed.map(skill => skill.id)).toEqual(['bad-manifest'])
    // 枚举面带出 scriptPolicyInvalid 标记：脚本工具按此拒绝执行，技能指令照常注入
    const [enumerated] = await listSkillFiles(agentDir)
    expect(enumerated.id).toBe('bad-manifest')
    expect(enumerated.scriptPolicyInvalid).toBe(true)
    expect(readSkillScriptPolicySync(join(skillsDir, 'bad-manifest')).invalid).toBe(true)
  })

  it('技能内容读取故障：按读取失败留痕跳过，不把半读内容当技能发布', async () => {
    await writeSkill(skillsDir, 'unreadable-skill')
    rules.push({
      method: 'readFile',
      match: args => String(args[0]).endsWith(join('unreadable-skill', 'SKILL.md')),
      error: errno('EACCES', '模拟指令文件不可读'),
      once: true,
    })
    // IO 故障与「形态不符」不同：技能从列表消失且有日志可查，不得静默发布空指令
    expect(await listSkillFiles(agentDir)).toEqual([])
    expect(await resolveSkillDir(agentDir, 'unreadable-skill')).toBe(join(skillsDir, 'unreadable-skill'))
  })

  it('保存绑定时 general 键一律剥除：通用代理走全集豁免，文件不存其行', async () => {
    await saveSkillBindings(agentDir, { [C().agents.novelGeneralId]: ['gen-skill'], 'novel-writer': ['w-skill'] })
    // general 走已安装技能全集豁免：提交含它也剥掉，避免与豁免口径双写漂移
    expect(await loadSkillBindings(agentDir)).toEqual({ 'novel-writer': ['w-skill'] })
    await saveSkillBindings(agentDir, { 'novel-writer': ['w-skill'] })
    expect(await loadSkillBindings(agentDir)).toEqual({ 'novel-writer': ['w-skill'] })
  })

  it('源目录无可安装条目（只有杂项文件）：按中文错误拒绝，不静默返回空结果', async () => {
    const source = join(workDir, 'src-empty')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'readme.txt'), '说明文件', 'utf-8')
    // 静默成功会让用户以为装好了：必须显式报出「目录里没有可安装的技能」
    await expect(installSkillsFromDirectory(agentDir, source))
      .rejects.toThrow('所选目录中没有可安装的技能')
  })

  it('同批两个源目录解析出同一技能 ID：后到条目跳过，先到条目照常安装', async () => {
    const source = join(workDir, 'src-dup-id')
    await mkdir(source, { recursive: true })
    await writeSkillWithManifestId(source, 'folder-one', 'same-id')
    await writeSkillWithManifestId(source, 'folder-two', 'same-id')
    const response = await installSkillsFromDirectory(agentDir, source)
    // 同 ID 两个来源：先到者占位（readdir 序），后到者跳过而不是覆盖
    expect(response.installed.map(skill => skill.id)).toEqual(['same-id'])
    expect(response.skipped).toEqual([{ name: 'folder-two', reason: '同批安装中技能 ID 冲突' }])
    // 落盘的是先到那一份（其 SKILL.md 指令内容可区分）
    const installedBody = await readFile(join(skillsDir, 'same-id', 'SKILL.md'), 'utf-8')
    expect(installedBody).toBe('指令 same-id')
  })

  it('源条目 lstat 故障：按无该条目静默跳过，不影响同批其余技能安装', async () => {
    const source = join(workDir, 'src-entry-lstat-fault')
    await mkdir(source, { recursive: true })
    await writeSkill(source, 'broken-entry')
    await writeSkill(source, 'healthy-entry')
    // 一次性故障只命中首次 lstat：安装入口的源条目探测（后续 readSkillFile 的 lstat 放行）
    // 放行安装前的技能树链接自检（第 1 次命中），故障落在安装入口的源条目探测
    rules.push({
      method: 'lstat',
      match: args => String(args[0]) === join(source, 'broken-entry'),
      error: errno('EIO', '模拟源条目探测失败'),
      skip: 1,
      once: true,
    })
    const response = await installSkillsFromDirectory(agentDir, source)
    // 探测失败的条目按「无该条目」处理（既不安装也不记 skipped），同批健康条目照常装入
    expect(response.installed.map(skill => skill.id)).toEqual(['healthy-entry'])
    expect(response.skipped).toEqual([])
    expect((await listSkillFiles(agentDir)).map(skill => skill.id)).toEqual(['healthy-entry'])
  })
})

// ============================================================
// 安装入口补边：kebab-case 硬校验、临时路径占用、跨形态旧包恢复
// ============================================================
describe('安装入口补边', () => {
  it('技能名含非法字符：按名称无效跳过，不进入安装流程', async () => {
    const source = join(workDir, 'src-bad-name')
    await mkdir(source, { recursive: true })
    // 名称正则不允许点号：id 将用作安装目录名，越界字符必须在入口拦掉
    await writeSkill(source, 'bad.name')
    const response = await installSkillsFromDirectory(agentDir, source)
    expect(response.installed).toEqual([])
    expect(response.skipped).toEqual([{ name: 'bad.name', reason: '技能 ID 须为 kebab-case' }])
  })

  it('安装入口 kebab 守卫不变量：非法名全在前置两道守卫被拒，readSkillFile 出口的 id 恒为 kebab', async () => {
    const source = join(workDir, 'src-kebab-invariant')
    await mkdir(source, { recursive: true })
    // 目录形态：目录名 kebab、清单 id 非法（大小写+下划线）→ readSkillFile 的 id 回落目录名后仍是 kebab
    await writeSkillWithManifestId(source, 'kebab-dir', 'Bad_Id')
    // 单文件形态：`.md` 后缀在两处守卫之前已被剥掉，故单文件 id 同样不带点
    await writeFile(join(source, 'good-single.md'), '单文件形态指令', 'utf-8')
    // 以下三类都因不符合官方 kebab-case（含点/含空格/大写）被前置守卫拒绝，
    // 走不到 readSkillFile 之后的第三道守卫
    await writeFile(join(source, 'weird.name.md'), '含点单文件', 'utf-8')
    await writeFile(join(source, 'UPPER.md'), '大写单文件', 'utf-8')
    await mkdir(join(source, 'Not Kebab'), { recursive: true })
    await writeFile(join(source, 'Not Kebab', 'SKILL.md'), '含空格目录', 'utf-8')

    const response = await installSkillsFromDirectory(agentDir, source)

    // 落盘 id 恒为 kebab：清单里的非法 id 不外泄，安装目录名/文件名取回落后的目录名与去后缀的单文件名
    expect(response.installed.map(skill => skill.id).sort()).toEqual(['good-single', 'kebab-dir'])
    expect((await readdir(skillsDir)).sort()).toEqual(['good-single.md', 'kebab-dir'])
    expect(await readFile(join(skillsDir, 'kebab-dir', 'SKILL.md'), 'utf-8')).toBe('指令 Bad_Id')
    expect(await readFile(join(skillsDir, 'good-single.md'), 'utf-8')).toBe('单文件形态指令')
    // 拒绝原因逐条对应前置守卫（readdir 序不保证，按名字排序后比对）
    const skipped = [...response.skipped].sort((a, b) => a.name.localeCompare(b.name))
    expect(skipped).toEqual([
      { name: 'Not Kebab', reason: '技能 ID 须为 kebab-case' },
      { name: 'UPPER.md', reason: '技能 ID 须为 kebab-case' },
      { name: 'weird.name.md', reason: '技能 ID 须为 kebab-case' },
    ])
  })

  it('临时安装路径已被占用：拒绝安装（禁止把旧副本合并进新包）', async () => {
    const source = join(workDir, 'src-tmp-busy')
    await mkdir(source, { recursive: true })
    await writeSkill(source, 'tmp-busy-skill')
    // 临时路径带随机 uuid，磁盘上无法预置同名条目：按路径前缀桩出「已存在」形态
    ctl.existsHit = '.tmp-tmp-busy-skill-'
    const response = await installSkillsFromDirectory(agentDir, source)
    ctl.existsHit = null
    expect(response.installed).toEqual([])
    expect(response.skipped).toEqual([
      { name: 'tmp-busy-skill', reason: '技能 tmp-busy-skill 安装失败：临时路径已被占用' },
    ])
  })

  it('跨形态旧包恢复也失败：记入 skipped 且不留残包（双形态原包均已移走）', async () => {
    // 先装出单文件形态 <id>.md（目录形态不存在），再以目录形态安装同一 id
    const sourceMd = join(workDir, 'src-cross-md')
    await mkdir(sourceMd, { recursive: true })
    await writeFile(join(sourceMd, 'cross-restore.md'), '单文件形态指令', 'utf-8')
    const first = await installSkillsFromDirectory(agentDir, sourceMd)
    expect(first.installed.map(s => s.id)).toEqual(['cross-restore'])
    expect(await resolveSkillDir(agentDir, 'cross-restore')).toBeNull()

    const sourceDir = join(workDir, 'src-cross-dir')
    await mkdir(sourceDir, { recursive: true })
    await writeSkill(sourceDir, 'cross-restore')
    // 新包就位失败 + 跨形态旧包（.md 形态）恢复失败：两条 rename 同时拒绝
    rules.push({ method: 'rename', match: args => String(args[0]).includes('.tmp-cross-restore-'), error: errno('EXDEV', '模拟新包就位失败') })
    rules.push({ method: 'rename', match: args => String(args[0]).includes('cross-restore.md.bak-'), error: errno('EXDEV', '模拟跨形态旧包恢复失败') })
    const second = await installSkillsFromDirectory(agentDir, sourceDir)
    expect(second.installed).toEqual([])
    expect(second.skipped).toEqual([{ name: 'cross-restore', reason: '技能 cross-restore 安装失败：模拟新包就位失败' }])
    // 恢复失败即两种形态的目标实体都不存在（.md 旧包留在备份名上，目录形态未就位）
    expect(await resolveSkillDir(agentDir, 'cross-restore')).toBeNull()
    const left = (await readdir(skillsDir)).filter(name => name.startsWith('cross-restore'))
    expect(left.length).toBe(1)
    expect(left[0]).toMatch(/^cross-restore\.md\.bak-/)
  })
})

// ============================================================
// 卸载定位：同一清单 ID 对应多个目录
// ============================================================
describe('卸载定位补边', () => {
  it('同一清单 ID 对应多个目录：拒绝定位（fail-closed，不猜删哪一个）', async () => {
    await writeSkillWithManifestId(skillsDir, 'dup-one', 'ambiguous-skill')
    await writeSkillWithManifestId(skillsDir, 'dup-two', 'ambiguous-skill')
    await expect(uninstallSkill(agentDir, 'ambiguous-skill')).rejects.toThrow('技能不存在')
    // 拒绝定位即两个候选目录都不动（避免误删用户数据）
    expect((await readdir(skillsDir)).sort()).toEqual(['dup-one', 'dup-two'])
  })
})


describe('安装残留补充', () => {
  it('原子替换中转目录 <target>.tmp-<uuid> 被识别为内部残留并移入回收目录', async () => {
    const uuid = '00000000-0000-4000-8000-000000000000'
    const tmpDir = `stale-target.tmp-${uuid}`
    await mkdir(join(skillsDir, tmpDir), { recursive: true })
    const source = join(workDir, 'src-tmp-uuid')
    await writeSkill(source, 'ok-tmp', '技能')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['ok-tmp'])

    const entries = await readdir(skillsDir)
    expect(entries).not.toContain(tmpDir)
    const trash = entries.filter(n => n.startsWith('.trash-'))
    expect(trash).toHaveLength(1)
    expect(await readdir(join(skillsDir, trash[0]))).toEqual([tmpDir])
  })
})

// ============================================================
// 技能目录树读取异常与启用态兜底
// ============================================================
describe('listSkillTree 边界与容错', () => {
  it('子目录 readdir 故障降级为空子节点；子文件 lstat 故障跳过该条', async () => {
    await writeSkill(skillsDir, 'tree-b')
    const nestedDir = join(skillsDir, 'tree-b', 'references')
    await mkdir(nestedDir, { recursive: true })
    await writeFile(join(nestedDir, 'keep.md'), 'x', 'utf-8')
    await writeFile(join(skillsDir, 'tree-b', 'vanish.md'), 'y', 'utf-8')
    rules.push({ method: 'readdir', match: args => String(args[0]) === nestedDir, error: errno('EACCES') })
    rules.push({ method: 'lstat', match: args => String(args[0]).endsWith('vanish.md'), error: errno('EIO') })

    const snapshot = await listSkillTree(agentDir)
    const root = snapshot.skills.find(node => node.key === 'tree-b')
    const dirNode = root?.children?.find(child => child.label === 'references')
    expect(dirNode?.children).toEqual([])
    expect(root?.children?.some(child => child.label === 'vanish.md')).toBe(false)
  })

  it('单文件技能列出后 lstat 失败：跳过该根节点而不整体失败', async () => {
    const singlePath = join(skillsDir, 'solo-vanish.md')
    await writeFile(singlePath, '独立技能内容', 'utf-8')
    rules.push({
      method: 'lstat',
      match: args => String(args[0]) === singlePath,
      error: errno('EIO'),
      skip: 1,
    })

    const snapshot = await listSkillTree(agentDir)
    expect(snapshot.skills.some(node => node.key === 'solo-vanish')).toBe(false)
  })

  it('技能停用清单读取失败时树仍返回，启用态按默认 on 兜底', async () => {
    await writeSkill(skillsDir, 'tree-a')
    const bundleBindings = join(bundleDir, 'agents', 'skill-bindings.json')
    await writeFile(bundleBindings, '{坏', 'utf-8')
    try {
      const snapshot = await listSkillTree(agentDir)
      const node = snapshot.skills.find(item => item.key === 'tree-a')
      expect(node?.skill?.disabledState).toBe('on')
    } finally {
      await writeFile(bundleBindings, JSON.stringify({ bindings: {} }), 'utf-8')
    }
  })
})
