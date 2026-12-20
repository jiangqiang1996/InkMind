/**
 * file-ops 补充覆盖（-extra，不改动既有 file-ops.spec.ts）
 *
 * 补充覆盖点：
 * - assertInsideCwd：realPathOrSelf 失败回退自身（realpathSync 抛错）、存在性探测走到驱动器根 break、
 *   符号链接（junction）逃逸守卫抛「路径越界」
 * - readTree：根目录不可读时留痕并抛中文错误（Error 与非 Error 抛出值两态）；符号链接条目过滤；原子写临时文件条目过滤
 * - readFile：非 ENOENT 读取错误原样上抛（目录按文本名强读）
 * - validateEntryName：非字符串名称拒绝
 * - assertValidEntryPath：'.' 根路径与 './' 归一后为根的变体拒绝
 * - normalizeEntryOpError：EEXIST/EBUSY 等映射为中文文案（保留 code）、无 code/未映射 code 原样透传
 * - renameEntry/deleteEntry/moveEntry/copyEntry 的 TOCTOU 原生错误归一路径
 * - moveEntry：源不存在归一中文错误、目标为文件时「目标路径不是目录」
 * - copyEntry：目标目录不存在、目标为文件、cp 原生失败归一
 * - resolveCopyName：点开头文件（无扩展名拆分）冲突派生副本名
 * - watchTree：普通变更通知、.inkmind 与原子写临时文件事件过滤、error 一次性留痕并关闭 watcher
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import type * as Fs from 'node:fs'
import { existsSync, symlinkSync, realpathSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  readTree,
  readFile,
  writeFile as writeEntryFile,
  createEntry,
  renameEntry,
  deleteEntry,
  moveEntry,
  copyEntry,
  importExternalEntries,
  watchTree,
} from '../../../src/main/fs/file-ops.js'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'

// 故障注入开关（hoisted，mock 工厂与用例共享）：
// - failRenameOnce/failRmOnce/failCpOnce：下一次对应调用以指定错误失败（null code 表示普通 Error）
// - realpathThrowFor：realpathSync 对以该前缀开头的路径抛错（realPathOrSelf 回退自身分支）
// - lstatRule/lstatSyncRule：lstat（异步）与 lstatSync（同步守卫）按「路径后缀 + 第 N 次命中」改写身份判定，
//   复现 existsSync 预检通过后条目被外部删除/替换的竞态窗口（同步侧 = 守卫逐段身份，异步侧 = 提交前 lstat）
const ctl = vi.hoisted(() => ({
  failRenameOnce: undefined as NodeJS.ErrnoException | Error | undefined,
  failRmOnce: undefined as NodeJS.ErrnoException | Error | undefined,
  failCpOnce: undefined as NodeJS.ErrnoException | Error | undefined,
  failMkdirOnce: undefined as NodeJS.ErrnoException | Error | undefined,
  failWriteFileOnce: undefined as NodeJS.ErrnoException | Error | undefined,
  failTmpWriteOnce: undefined as { code: string; dir: string } | undefined,
  realpathThrowFor: null as string | null,
  failReaddirOnce: undefined as unknown,
  lastWatchListener: null as ((eventType: string, filename: string | Buffer | null) => void) | null,
  lstatRule: null as LstatRule | null,
  lstatSyncRule: null as LstatRule | null,
  deleteAfterLstatOnce: null as string | null,
}))

// 身份改写规则：nth=0 表示每次命中都改写；mode 决定改写后的形态
type LstatMode = 'enoent' | 'denied' | 'symlink' | 'file' | 'special'
interface LstatRule {
  suffix: string
  nth: number
  mode: LstatMode
  count: number
}

/** 以真实 Stats 为原型派生改写形态的副本：保留 dev/mode 等字段读取，仅改写形态判定方法 */
function retypeStats(info: Fs.Stats, mode: LstatMode): Fs.Stats {
  const derived = Object.create(info) as Fs.Stats
  derived.isSymbolicLink = () => mode === 'symlink'
  derived.isFile = () => mode === 'file'
  derived.isDirectory = () => mode === 'file' || mode === 'special' ? false : info.isDirectory()
  return derived
}

/** 规则命中判定：路径后缀匹配且处于指定的命中序号（nth=0 为不限序号） */
function ruleApplies(rule: LstatRule | null, path: unknown): boolean {
  if (!rule) return false
  const key = String(path).replace(/\\/g, '/')
  if (!key.endsWith(rule.suffix)) return false
  rule.count += 1
  return rule.nth === 0 || rule.count === rule.nth
}

function errno(code: string | null): Error {
  const err = new Error(code ? `模拟故障: ${code}` : '模拟无 code 故障') as NodeJS.ErrnoException
  if (code) err.code = code
  return err
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    rename: ((...args: Parameters<typeof actual.rename>) => {
      if (ctl.failRenameOnce) {
        const e = ctl.failRenameOnce
        ctl.failRenameOnce = undefined
        return Promise.reject(e)
      }
      return actual.rename(...args)
    }) as typeof actual.rename,
    rm: ((...args: Parameters<typeof actual.rm>) => {
      if (ctl.failRmOnce) {
        const e = ctl.failRmOnce
        ctl.failRmOnce = undefined
        return Promise.reject(e)
      }
      return actual.rm(...args)
    }) as typeof actual.rm,
    cp: ((...args: Parameters<typeof actual.cp>) => {
      if (ctl.failCpOnce) {
        const e = ctl.failCpOnce
        ctl.failCpOnce = undefined
        return Promise.reject(e)
      }
      return actual.cp(...args)
    }) as typeof actual.cp,
    mkdir: ((...args: Parameters<typeof actual.mkdir>) => {
      if (ctl.failMkdirOnce) {
        const e = ctl.failMkdirOnce
        ctl.failMkdirOnce = undefined
        return Promise.reject(e)
      }
      return actual.mkdir(...args)
    }) as typeof actual.mkdir,
    writeFile: ((...args: Parameters<typeof actual.writeFile>) => {
      // 原子写临时文件故障与普通写入故障分开注入：状态存储等前置写入不得误吞故障开关
      const target = String(args[0])
      const isTmpWrite = basename(target).startsWith(C().paths.atomicWriteTmpPrefix)
      // 仅命中指定目标目录的临时文件（状态存储自愈写同样走原子写，不得被误注入）
      if (ctl.failTmpWriteOnce && isTmpWrite && dirname(target) === ctl.failTmpWriteOnce.dir) {
        const e = errno(ctl.failTmpWriteOnce.code)
        ctl.failTmpWriteOnce = undefined
        return Promise.reject(e)
      }
      if (ctl.failWriteFileOnce && !isTmpWrite) {
        const e = ctl.failWriteFileOnce
        ctl.failWriteFileOnce = undefined
        return Promise.reject(e)
      }
      return actual.writeFile(...args)
    }) as typeof actual.writeFile,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (ctl.failReaddirOnce !== undefined) {
        const e = ctl.failReaddirOnce
        ctl.failReaddirOnce = undefined
        return Promise.reject(e)
      }
      return actual.readdir(...args)
    }) as typeof actual.readdir,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      if (ruleApplies(ctl.lstatRule, args[0])) {
        if (ctl.lstatRule!.mode === 'enoent') throw errno('ENOENT')
        if (ctl.lstatRule!.mode === 'denied') throw errno('EACCES')
        return retypeStats(await actual.lstat(...args) as Fs.Stats, ctl.lstatRule!.mode)
      }
      const info = await actual.lstat(...args)
      // 复现「readdir/lstat 通过后、随后的字数统计读取前文件被删除」的竞态窗口
      if (ctl.deleteAfterLstatOnce && String(args[0]).replace(/\\/g, '/').endsWith(ctl.deleteAfterLstatOnce)) {
        ctl.deleteAfterLstatOnce = null
        await actual.rm(args[0], { recursive: true, force: true }).catch(() => undefined)
      }
      return info
    }) as typeof actual.lstat,
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  const realpathSync = ((p: Parameters<typeof actual.realpathSync>[0]) => {
    if (ctl.realpathThrowFor !== null && String(p).startsWith(ctl.realpathThrowFor)) {
      throw errno('EPERM')
    }
    return actual.realpathSync(p)
  }) as typeof actual.realpathSync
  // 保留 .native 子属性（展开模块对象不会带上函数属性）
  realpathSync.native = actual.realpathSync.native
  return {
    ...actual,
    realpathSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      if (ruleApplies(ctl.lstatSyncRule, args[0])) {
        // 守卫的 ENOENT 探测：抛带 code 的原生错误（lstatOrNull 归一为「不存在」）
        if (ctl.lstatSyncRule!.mode === 'enoent') throw errno('ENOENT')
        if (ctl.lstatSyncRule!.mode === 'denied') throw errno('EACCES')
        // throwIfNoEntry 缺省下真实 lstatSync 恒返回 Stats（不存在的路径直接抛错）
        return retypeStats(actual.lstatSync(...args) as Fs.Stats, ctl.lstatSyncRule!.mode)
      }
      return actual.lstatSync(...args)
    }) as typeof actual.lstatSync,
    // 透传真实 watch 的同时捕获事件回调：供「filename 为空直接返回」分支的确定性触发
    watch: ((...args: Parameters<typeof actual.watch>) => {
      const w = (actual.watch as (...a: unknown[]) => Fs.FSWatcher)(...args)
      // file-ops 以 watch(path, listener) 两参形态调用：listener 位于末参（字符串路径时）
      const listener = args[args.length - 1]
      ctl.lastWatchListener = typeof listener === 'function' ? listener as typeof ctl.lastWatchListener : null
      return w
    }) as typeof actual.watch,
  }
})

let cwd: string

function resetCtl(): void {
  ctl.failRenameOnce = undefined
  ctl.failRmOnce = undefined
  ctl.failCpOnce = undefined
  ctl.failMkdirOnce = undefined
  ctl.failWriteFileOnce = undefined
  ctl.failTmpWriteOnce = undefined
  ctl.failReaddirOnce = undefined
  ctl.realpathThrowFor = null
  ctl.lstatRule = null
  ctl.lstatSyncRule = null
  ctl.deleteAfterLstatOnce = null
  ctl.lastWatchListener = null
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'file-ops-extra-'))
  resetCtl()
})

afterEach(async () => {
  resetCtl()
  await rmWithRetry(cwd)
})

describe('assertInsideCwd（守卫内部分支）', () => {
  it('realpathSync 失败时回退路径自身，合法目标不受影响', async () => {
    await writeFile(join(cwd, 'ok.md'), '内容', 'utf-8')
    // 强制 realpathSync 对该 cwd 抛错：realPathOrSelf 捕获后返回原路径，守卫按词法路径继续判定
    ctl.realpathThrowFor = cwd
    try {
      expect(await readFile(cwd, 'ok.md')).toBe('内容')
    } finally {
      resetCtl()
    }
  })

  it('目标全链不存在时探测走到驱动器根后按词法边界判定', async () => {
    // 以不存在的驱动器为工作区：existsSync 全链 false，探测循环一路向上直到
    // parent === probe（驱动器根）break；realpathSync 失败回退词法路径（realPathOrSelf catch），
    // 守卫放行后按 ENOENT 归一中文——验证退化输入不崩守卫、错误文案仍中文化
    await expect(readFile('Q:\\ws', 'ghost/missing.md')).rejects.toThrow('文件不存在或已被移动')
  })

  it('junction 指向工作区外时按符号链接逃逸拒绝', async () => {
    // 真实 junction：词法路径在工作区内，realpath 投影到工作区外——第二道守卫必须拦截
    const outside = await mkdtemp(join(tmpdir(), 'file-ops-outside-'))
    try {
      await writeFile(join(outside, 'secret.md'), '外部内容', 'utf-8')
      symlinkSync(outside, join(cwd, 'link'), 'junction')
      await expect(readFile(cwd, 'link/secret.md')).rejects.toThrow('路径越界')
    } finally {
      await rmWithRetry(outside)
    }
  })
})

describe('readTree（补充）', () => {
  it('根目录不可读时留痕并抛中文错误（渲染层错误态）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(readTree(join(cwd, '不存在的根'))).rejects.toThrow('工作空间目录读取失败')
    expect(errSpy).toHaveBeenCalledTimes(1)
    // 非 Error 抛出值归一为字符串消息（不抛英文 TypeError）
    ctl.failReaddirOnce = '字符串故障'
    await expect(readTree(cwd)).rejects.toThrow('工作空间目录读取失败：字符串故障')
    errSpy.mockRestore()
  })

  it('符号链接条目与原子写临时文件条目均被过滤', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'file-ops-tree-outside-'))
    try {
      await writeFile(join(cwd, '可见.md'), '内容', 'utf-8')
      await writeFile(join(cwd, `${C().paths.atomicWriteTmpPrefix}12345-abc`), 'tmp', 'utf-8')
      symlinkSync(outside, join(cwd, 'tree-link'), 'junction')
      const tree = await readTree(cwd)
      const names = tree.map(n => n.name)
      expect(names).toEqual(['可见.md'])
    } finally {
      await rmWithRetry(outside)
    }
  })
})

describe('readFile（补充）', () => {
  it('EISDIR 读取错误归一为 entryOpErrors 中文文案且保留 code（目录按文本名强读）', async () => {
    await mkdir(join(cwd, 'adir.md'), { recursive: true })
    // 与写/删/移入口同口径：errno 有映射即归一中文文案，不再把原生英文消息直达渲染层
    await expect(readFile(cwd, 'adir.md')).rejects.toMatchObject({
      message: C().uiMessages.entryOpErrors.EISDIR,
      code: 'EISDIR',
    })
  })
})

describe('条目名称/路径守卫（补充）', () => {
  it('非字符串名称被拒绝', async () => {
    await expect(
      createEntry(cwd, '', null as unknown as string, 'file'),
    ).rejects.toThrow('名称无效')
  })

  it('根路径 "." 被条目路径守卫拒绝', async () => {
    await expect(deleteEntry(cwd, '.')).rejects.toThrow('路径无效')
  })

  it('归一化后回到根的变体 "./" 被拒绝', async () => {
    // './' normalize 后为 '.'，防止 join(cwd,'./') 解析回工作空间根被整树删除
    await expect(deleteEntry(cwd, './')).rejects.toThrow('路径无效')
  })

  it('Windows 保留设备名与尾随点名称被拒绝（跨平台对齐）', async () => {
    for (const name of ['CON', 'con.txt', 'NUL', 'COM1.md', 'LPT9']) {
      await expect(createEntry(cwd, '', name, 'file'), name).rejects.toThrow('名称无效')
      expect(existsSync(join(cwd, name))).toBe(false)
    }
    await expect(createEntry(cwd, '', '尾随点.', 'file')).rejects.toThrow('名称无效')
    await expect(createEntry(cwd, '', '尾随点. ', 'file')).rejects.toThrow('名称无效')
    // 合法名称（不含保留名基名）照常放行
    await createEntry(cwd, '', 'converter.md', 'file')
    expect(existsSync(join(cwd, 'converter.md'))).toBe(true)
  })
})

describe('原生竞态错误归一（TOCTOU）', () => {
  it('renameEntry：rename 报 EEXIST 归一为中文文案且保留 code', async () => {
    await writeFile(join(cwd, 'a.md'), '内容', 'utf-8')
    ctl.failRenameOnce = errno('EEXIST')
    try {
      await expect(renameEntry(cwd, 'a.md', 'b.md')).rejects.toMatchObject({
        message: C().uiMessages.entryOpErrors.EEXIST,
        code: 'EEXIST',
      })
    } finally {
      resetCtl()
    }
    // 归一失败不产生半截状态：源文件仍在
    expect(existsSync(join(cwd, 'a.md'))).toBe(true)
  })

  it('deleteEntry：rm 报 EBUSY 归一为占用文案且保留 code', async () => {
    await writeFile(join(cwd, 'busy.md'), '内容', 'utf-8')
    ctl.failRmOnce = errno('EBUSY')
    try {
      await expect(deleteEntry(cwd, 'busy.md')).rejects.toMatchObject({
        message: C().uiMessages.entryOpErrors.EBUSY,
        code: 'EBUSY',
      })
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, 'busy.md'))).toBe(true)
  })

  it('moveEntry：rename 报未映射 code 时原样透传', async () => {
    await mkdir(join(cwd, '源'), { recursive: true })
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '源', 'f.md'), '内容', 'utf-8')
    ctl.failRenameOnce = errno('EWEIRD')
    try {
      // 未在 entryOpErrors 映射表内的 code：不编造文案，原生错误原样上抛
      await expect(moveEntry(cwd, '源/f.md', '目标')).rejects.toMatchObject({ code: 'EWEIRD' })
    } finally {
      resetCtl()
    }
  })

  it('copyEntry：cp 报无 code 错误时原样透传', async () => {
    await writeFile(join(cwd, 's.md'), '内容', 'utf-8')
    ctl.failCpOnce = errno(null)
    try {
      await expect(copyEntry(cwd, 's.md', '')).rejects.toThrow('模拟无 code 故障')
    } finally {
      resetCtl()
    }
  })

  it('createEntry：existsSync 与落盘之间目标被抢先创建（EEXIST）归一为中文文案', async () => {
    ctl.failMkdirOnce = errno('EEXIST')
    try {
      await expect(createEntry(cwd, '', '抢先目录', 'directory')).rejects.toMatchObject({
        message: C().uiMessages.entryOpErrors.EEXIST,
        code: 'EEXIST',
      })
    } finally {
      resetCtl()
    }
    ctl.failWriteFileOnce = errno('EEXIST')
    try {
      await expect(createEntry(cwd, '', '抢先文件.md', 'file')).rejects.toMatchObject({
        message: C().uiMessages.entryOpErrors.EEXIST,
        code: 'EEXIST',
      })
    } finally {
      resetCtl()
    }
    // 归一失败不产生半截状态：两条目标均未落盘
    expect(existsSync(join(cwd, '抢先目录'))).toBe(false)
    expect(existsSync(join(cwd, '抢先文件.md'))).toBe(false)
  })

  it('writeFile：原子写临时文件失败（EPERM 占用）归一为占用文案且不留半截文件', async () => {
    ctl.failTmpWriteOnce = { code: 'EPERM', dir: cwd }
    try {
      await expect(writeEntryFile(cwd, '新稿.md', '内容')).rejects.toMatchObject({
        message: C().uiMessages.entryOpErrors.EPERM,
        code: 'EPERM',
      })
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '新稿.md'))).toBe(false)
    expect(readdirSync(cwd).filter(name => name.startsWith(C().paths.atomicWriteTmpPrefix))).toEqual([])
  })
})

describe('moveEntry（补充）', () => {
  it('源不存在时归一为中文错误', async () => {
    await mkdir(join(cwd, '目标'), { recursive: true })
    await expect(moveEntry(cwd, 'missing.md', '目标')).rejects.toThrow('路径不存在或不可访问')
  })

  it('目标为文件而非目录时拒绝', async () => {
    await writeFile(join(cwd, 's.md'), '内容', 'utf-8')
    await writeFile(join(cwd, 't.md'), '占位', 'utf-8')
    await expect(moveEntry(cwd, 's.md', 't.md')).rejects.toThrow('目标路径不是目录')
  })
})

describe('copyEntry（补充）', () => {
  it('目标目录不存在时拒绝', async () => {
    await writeFile(join(cwd, 's.md'), '内容', 'utf-8')
    await expect(copyEntry(cwd, 's.md', '不存在')).rejects.toThrow('目标目录不存在')
  })

  it('目标为文件而非目录时拒绝', async () => {
    await writeFile(join(cwd, 's.md'), '内容', 'utf-8')
    await writeFile(join(cwd, 't.md'), '占位', 'utf-8')
    await expect(copyEntry(cwd, 's.md', 't.md')).rejects.toThrow('目标路径不是目录')
  })

  it('点开头文件冲突时整体加副本后缀（扩展名不参与拆分）', async () => {
    await writeFile(join(cwd, '.gitignore'), 'rules', 'utf-8')
    await mkdir(join(cwd, '目标'), { recursive: true })
    await writeFile(join(cwd, '目标', '.gitignore'), '既有', 'utf-8')
    const result = await copyEntry(cwd, '.gitignore', '目标')
    expect(result).toEqual({ finalPath: '目标/.gitignore - 副本' })
    // 既有文件不被覆盖
    expect(await readFile(cwd, '目标/.gitignore')).toBe('既有')
  })
})

describe('watchTree', () => {
  // 真实 fs.watch 监听必须用 native 长路径：Windows 临时目录的 8.3 短名形态（ADMINI~1）
  // 会让 libuv 事件回调的路径前缀断言失败（进程级崩溃）；生产 cwd 来自窗口锚点，恒为长路径形态
  let watchDir: string

  beforeEach(() => {
    watchDir = realpathSync.native(cwd)
  })

  it('普通文件变更触发通知；.inkmind 与原子写临时文件事件被过滤', async () => {
    const events: string[] = []
    const watcher = watchTree(watchDir, (_event, relPath) => {
      events.push(relPath)
    })
    try {
      await mkdir(join(watchDir, INKMIND_DIR), { recursive: true })
      await writeFile(join(watchDir, INKMIND_DIR, 'status.json'), '{}', 'utf-8')
      await writeFile(join(watchDir, `${C().paths.atomicWriteTmpPrefix}999-xyz`), 'tmp', 'utf-8')
      // 触发真实变更：可见文件写入必须产生 change 通知（POSIX 相对路径）
      await writeFile(join(watchDir, '可见.md'), '内容', 'utf-8')
      await vi.waitFor(() => {
        expect(events).toContain('可见.md')
      }, { timeout: 5000, interval: 100 })
      // 全程不得出现被过滤路径（.inkmind 与原子写临时文件）
      expect(
        events.some(p =>
          p === INKMIND_DIR ||
          p.startsWith(`${INKMIND_DIR}/`) ||
          p.split('/').some(s => s.startsWith(C().paths.atomicWriteTmpPrefix)),
        ),
      ).toBe(false)
    } finally {
      watcher.close()
    }
  })

  it('error 事件一次性留痕并关闭 watcher（重复触发不刷日志）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const watcher = watchTree(watchDir, () => undefined)
    let closed = false
    watcher.on('close', () => { closed = true })
    try {
      watcher.emit('error', new Error('监听故障'))
      watcher.emit('error', new Error('监听故障2'))
      // 一次性留痕 + error 处理内部关闭 watcher（close 事件为关闭的可观测结果）
      await vi.waitFor(() => {
        expect(closed).toBe(true)
      })
      expect(errSpy).toHaveBeenCalledTimes(1)
    } finally {
      watcher.close()
      errSpy.mockRestore()
    }
  })

  it('事件 filename 为空时直接忽略，不产生通知（原名）', () => {
    const events: string[] = []
    const watcher = watchTree(watchDir, (_event, relPath) => {
      events.push(relPath)
    })
    try {
      // 底层回调在部分平台可传 null filename：守卫分支直接返回，不进入路径归一/过滤链
      expect(ctl.lastWatchListener).toBeTypeOf('function')
      ctl.lastWatchListener!('change', null)
      expect(events).toEqual([])
    } finally {
      watcher.close()
    }
  })
})

// 竞态窗口复现：existsSync 预检通过后条目被外部删除/替换。同步侧 lstatSync = canonical 守卫逐段身份，
// 异步侧 lstat = 提交前的真实身份复核；序号按各入口的守卫调用次序定位（见各用例注释）。
describe('竞态窗口下的身份复核', () => {
  /** 命中路径的 POSIX 形态：lstat/lstatSync 规则按后缀匹配 */
  function posixOf(abs: string): string {
    return abs.replace(/\\/g, '/')
  }

  it('createEntry：父目录在 existsSync 与守卫之间消失，按「父目录不存在」拒绝', async () => {
    await mkdir(join(cwd, '资料'), { recursive: true })
    // 守卫第 1 次（assertInsideCwd 词法预检）放行，第 2 次（父目录身份复核）判为不存在
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '资料')), nth: 2, mode: 'enoent', count: 0 }
    try {
      await expect(createEntry(cwd, '资料', '新稿.md', 'file')).rejects.toThrow('父目录不存在')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '资料', '新稿.md'))).toBe(false)
  })

  it('createEntry：父目录在锁内复核前消失，同样按「父目录不存在」拒绝（提交前复查）', async () => {
    await mkdir(join(cwd, '资料'), { recursive: true })
    // 第 1/2 次为预检（根 + 父目录），第 3/4 次为锁内复核（根 + 父目录）：第 4 次判不存在
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '资料')), nth: 4, mode: 'enoent', count: 0 }
    try {
      await expect(createEntry(cwd, '资料', '锁内消失.md', 'file')).rejects.toThrow('父目录不存在')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '资料', '锁内消失.md'))).toBe(false)
  })

  it('createEntry：绝对路径与盘符路径的父目录参数按路径无效拒绝', async () => {
    // 词法绝对路径（POSIX 根与 Windows 盘符）不得被 join 拼成工作空间内的相对目标
    await expect(createEntry(cwd, '/绝对/资料', 'x.md', 'file')).rejects.toThrow(C().uiMessages.entryPathInvalid)
    await expect(createEntry(cwd, 'C:/盘符/资料', 'x.md', 'file')).rejects.toThrow(C().uiMessages.entryPathInvalid)
    expect(existsSync(join(cwd, '绝对'))).toBe(false)
  })

  it('renameEntry：源在 existsSync 与守卫之间消失，按中文不存在文案拒绝', async () => {
    await writeFile(join(cwd, '旧名.md'), '内容', 'utf-8')
    // 守卫第 1 次（词法预检）放行，第 2 次（源身份复核 kind=any）判为不存在
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '旧名.md')), nth: 2, mode: 'enoent', count: 0 }
    try {
      await expect(renameEntry(cwd, '旧名.md', '新名.md')).rejects.toThrow(C().uiMessages.entryOpErrors.ENOENT)
    } finally {
      resetCtl()
    }
    // 拒绝面不产生改名副作用
    expect(existsSync(join(cwd, '旧名.md'))).toBe(true)
    expect(existsSync(join(cwd, '新名.md'))).toBe(false)
  })

  it('renameEntry：提交前 lstat 失败（源已消失）归一为中文不存在文案', async () => {
    await writeFile(join(cwd, '改名源.md'), '内容', 'utf-8')
    // 同步守卫放行，异步 lstat（rename 之前的真实身份复核）报 ENOENT
    ctl.lstatRule = { suffix: posixOf(join(cwd, '改名源.md')), nth: 1, mode: 'enoent', count: 0 }
    try {
      await expect(renameEntry(cwd, '改名源.md', '改名目标.md')).rejects.toThrow(C().uiMessages.entryOpErrors.ENOENT)
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '改名源.md'))).toBe(true)
  })

  it('renameEntry：源被替换为链接时按路径越界拒绝', async () => {
    await writeFile(join(cwd, '链接源.md'), '内容', 'utf-8')
    ctl.lstatRule = { suffix: posixOf(join(cwd, '链接源.md')), nth: 1, mode: 'symlink', count: 0 }
    try {
      await expect(renameEntry(cwd, '链接源.md', '链接目标.md')).rejects.toThrow('路径越界')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '链接目标.md'))).toBe(false)
  })

  it('deleteEntry：目标在 existsSync 与守卫之间消失，按中文不存在文案拒绝', async () => {
    await writeFile(join(cwd, '待删.md'), '内容', 'utf-8')
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '待删.md')), nth: 2, mode: 'enoent', count: 0 }
    try {
      await expect(deleteEntry(cwd, '待删.md')).rejects.toThrow(C().uiMessages.entryOpErrors.ENOENT)
    } finally {
      resetCtl()
    }
    // 拒绝面不得误删：条目仍在
    expect(existsSync(join(cwd, '待删.md'))).toBe(true)
  })

  it('deleteEntry：目标被替换为链接时按路径越界拒绝', async () => {
    await writeFile(join(cwd, '链接待删.md'), '内容', 'utf-8')
    ctl.lstatRule = { suffix: posixOf(join(cwd, '链接待删.md')), nth: 1, mode: 'symlink', count: 0 }
    try {
      await expect(deleteEntry(cwd, '链接待删.md')).rejects.toThrow('路径越界')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '链接待删.md'))).toBe(true)
  })

  it('moveEntry：源在 existsSync 与守卫之间消失，按中文不存在文案拒绝', async () => {
    await mkdir(join(cwd, '移动源'), { recursive: true })
    await mkdir(join(cwd, '移动目标'), { recursive: true })
    await writeFile(join(cwd, '移动源', 'f.md'), '内容', 'utf-8')
    // 守卫第 1 次（assertInsideCwd 词法预检）放行，第 2 次（锁内源身份复核）判为不存在
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '移动源', 'f.md')), nth: 2, mode: 'enoent', count: 0 }
    try {
      await expect(moveEntry(cwd, '移动源/f.md', '移动目标')).rejects.toThrow(C().uiMessages.entryOpErrors.ENOENT)
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '移动源', 'f.md'))).toBe(true)
  })

  it('moveEntry：源被替换为链接时按路径越界拒绝', async () => {
    await mkdir(join(cwd, '链接移动源'), { recursive: true })
    await mkdir(join(cwd, '链接移动目标'), { recursive: true })
    await writeFile(join(cwd, '链接移动源', 'f.md'), '内容', 'utf-8')
    ctl.lstatRule = { suffix: posixOf(join(cwd, '链接移动源', 'f.md')), nth: 1, mode: 'symlink', count: 0 }
    try {
      await expect(moveEntry(cwd, '链接移动源/f.md', '链接移动目标')).rejects.toThrow('路径越界')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '链接移动目标', 'f.md'))).toBe(false)
  })

  it('moveEntry：目标目录的 lstat 判为非目录时按「目标路径不是目录」拒绝', async () => {
    await writeFile(join(cwd, '形态源.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '形态目标'), { recursive: true })
    // 同步守卫全程看到真实目录，锁内 lstat 判为文件形态（预检与身份复核之间被替换）
    ctl.lstatRule = { suffix: posixOf(join(cwd, '形态目标')), nth: 1, mode: 'file', count: 0 }
    try {
      await expect(moveEntry(cwd, '形态源.md', '形态目标')).rejects.toThrow('目标路径不是目录')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '形态源.md'))).toBe(true)
  })

  it('moveEntry：目标目录在锁内守卫判为不存在时按「目标目录不存在」拒绝', async () => {
    await writeFile(join(cwd, '守卫源.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '守卫目标'), { recursive: true })
    // 守卫前三次（destDirAbs 词法预检、destDirAbs 预检、destAbs 预检）放行，第 4 次（锁内目标目录身份复核）判为不存在
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '守卫目标')), nth: 4, mode: 'enoent', count: 0 }
    try {
      await expect(moveEntry(cwd, '守卫源.md', '守卫目标')).rejects.toThrow('目标目录不存在')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '守卫源.md'))).toBe(true)
    expect(existsSync(join(cwd, '守卫目标', '守卫源.md'))).toBe(false)
  })

  it('moveEntry：目标目录不可访问的守卫错误原样上抛（不误报为目标不是目录）', async () => {
    await mkdir(join(cwd, '拒权源'), { recursive: true })
    await mkdir(join(cwd, '拒权目标'), { recursive: true })
    await writeFile(join(cwd, '拒权源', 'f.md'), '内容', 'utf-8')
    // 守卫前两次（destDirAbs 词法预检与 destAbs 预检）放行，第 3 次（目标身份复核）报 EACCES：
    // 守卫文案「路径无法访问」不在「父级不是目录/不是普通目录」归一面内，必须原样上抛
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '拒权目标')), nth: 3, mode: 'denied', count: 0 }
    try {
      await expect(moveEntry(cwd, '拒权源/f.md', '拒权目标')).rejects.toThrow('路径无法访问')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '拒权源', 'f.md'))).toBe(true)
  })

  it('copyEntry：源在 existsSync 与守卫之间消失，按中文不存在文案拒绝', async () => {
    await writeFile(join(cwd, '复制消失源.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '复制消失目标'), { recursive: true })
    // 守卫第 1 次（assertInsideCwd 词法预检）放行，第 2 次（源身份复核）判为不存在
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '复制消失源.md')), nth: 2, mode: 'enoent', count: 0 }
    try {
      await expect(copyEntry(cwd, '复制消失源.md', '复制消失目标')).rejects.toThrow(C().uiMessages.entryOpErrors.ENOENT)
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '复制消失目标', '复制消失源.md'))).toBe(false)
  })

  it('copyEntry：源被替换为链接时按路径越界拒绝', async () => {
    await writeFile(join(cwd, '链接复制源.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '链接复制目标'), { recursive: true })
    ctl.lstatRule = { suffix: posixOf(join(cwd, '链接复制源.md')), nth: 1, mode: 'symlink', count: 0 }
    try {
      await expect(copyEntry(cwd, '链接复制源.md', '链接复制目标')).rejects.toThrow('路径越界')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '链接复制目标', '链接复制源.md'))).toBe(false)
  })

  it('copyEntry：目标目录在锁内守卫判为不存在时按「目标目录不存在」拒绝', async () => {
    await writeFile(join(cwd, '复制守卫源.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '复制守卫目标'), { recursive: true })
    // 守卫前两次（destDirPath 词法预检、destDirAbs 预检）放行，第 3 次（锁内目标目录身份复核）判为不存在
    ctl.lstatSyncRule = { suffix: posixOf(join(cwd, '复制守卫目标')), nth: 3, mode: 'enoent', count: 0 }
    try {
      await expect(copyEntry(cwd, '复制守卫源.md', '复制守卫目标')).rejects.toThrow('目标目录不存在')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '复制守卫目标', '复制守卫源.md'))).toBe(false)
  })

  it('copyEntry：源树内含 junction 时按路径越界拒绝（cp 保留链接会成为越权载体）', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'file-ops-copy-outside-'))
    try {
      await writeFile(join(outside, 'secret.md'), '外部内容', 'utf-8')
      await mkdir(join(cwd, '含链接源'), { recursive: true })
      await writeFile(join(cwd, '含链接源', '正文.md'), '内容', 'utf-8')
      symlinkSync(outside, join(cwd, '含链接源', 'link'), 'junction')
      await mkdir(join(cwd, '含链接目标'), { recursive: true })
      await expect(copyEntry(cwd, '含链接源', '含链接目标')).rejects.toThrow('路径越界')
      // 拒绝面不产生半截副本
      expect(existsSync(join(cwd, '含链接目标', '含链接源'))).toBe(false)
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('copyEntry：源既非普通文件也非目录时按「路径不是普通文件或目录」拒绝', async () => {
    await writeFile(join(cwd, '特殊形态源.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '特殊形态目标'), { recursive: true })
    // 源被替换为设备/套接字一类特殊条目：逐段链接检查不得把它当普通文件放行
    ctl.lstatRule = { suffix: posixOf(join(cwd, '特殊形态源.md')), nth: 0, mode: 'special', count: 0 }
    try {
      await expect(copyEntry(cwd, '特殊形态源.md', '特殊形态目标')).rejects.toThrow('路径不是普通文件或目录')
    } finally {
      resetCtl()
    }
    expect(existsSync(join(cwd, '特殊形态目标', '特殊形态源.md'))).toBe(false)
  })

  it('readTree：条目在 readdir 后消失（lstat ENOENT）时静默跳过', async () => {
    await writeFile(join(cwd, '保留.md'), '内容', 'utf-8')
    await writeFile(join(cwd, '消失.md'), '内容', 'utf-8')
    ctl.lstatRule = { suffix: posixOf(join(cwd, '消失.md')), nth: 0, mode: 'enoent', count: 0 }
    let tree
    try {
      tree = await readTree(cwd)
    } finally {
      resetCtl()
    }
    expect(tree.map(node => node.name)).toEqual(['保留.md'])
  })

  it('readTree：目录在 readdir 与递归之间被移除时跳过该子树，其余节点照常返回', async () => {
    await mkdir(join(cwd, '消失目录'), { recursive: true })
    await writeFile(join(cwd, '消失目录', '内.md'), '内容', 'utf-8')
    await writeFile(join(cwd, '保留.md'), '内容', 'utf-8')
    ctl.deleteAfterLstatOnce = posixOf(join(cwd, '消失目录'))
    const tree = await readTree(cwd)
    expect(tree.map(node => node.name)).toEqual(['保留.md'])
  })

  it('readTree：字数统计读取失败（lstat 后文件被删）不影响树节点与其余条目', async () => {
    await writeFile(join(cwd, '统计失败.md'), '内容', 'utf-8')
    await writeFile(join(cwd, '正常.md'), '内容', 'utf-8')
    ctl.deleteAfterLstatOnce = posixOf(join(cwd, '统计失败.md'))
    const tree = await readTree(cwd)
    expect(tree.map(node => node.name).sort()).toEqual(['正常.md', '统计失败.md'].sort())
    const failed = tree.find(node => node.name === '统计失败.md')
    expect(failed?.wordCount).toBeUndefined()
    expect(tree.find(node => node.name === '正常.md')?.wordCount).toBeGreaterThan(0)
  })

  it('readTree：文本文件多于一屏时字数统计按并发闸排队（不一次性打开全部句柄）', async () => {
    for (let i = 0; i < 20; i++) await writeFile(join(cwd, `批量-${i}.md`), `内容 ${i}`, 'utf-8')
    const tree = await readTree(cwd)
    expect(tree).toHaveLength(20)
    expect(tree.every(node => (node.wordCount ?? 0) > 0)).toBe(true)
  })

  it('readTree：条目真实身份非普通文件或目录时该节点被丢弃，其余节点照常返回', async () => {
    await writeFile(join(cwd, '保留.md'), '内容', 'utf-8')
    await mkdir(join(cwd, '资料'), { recursive: true })
    await writeFile(join(cwd, '资料', '章纲.md'), '内容', 'utf-8')
    await writeFile(join(cwd, '异常.md'), '内容', 'utf-8')
    // readdir 之后条目被替换为设备/套接字一类特殊条目：守卫拒绝该条目，目录其余部分不受牵连
    ctl.lstatRule = { suffix: posixOf(join(cwd, '异常.md')), nth: 0, mode: 'special', count: 0 }
    let tree
    try {
      tree = await readTree(cwd)
    } finally {
      resetCtl()
    }
    expect(tree.map(node => node.name)).toEqual(['资料', '保留.md'])
    const dir = tree[0]!
    expect(dir.children?.map(node => node.name)).toEqual(['章纲.md'])
  })

  it('importExternalEntries：目标目录 lstat 拒绝时归一为「目标目录不存在」', async () => {
    const destName = '导入目标丢失'
    await mkdir(join(cwd, destName), { recursive: true })
    const external = await mkdtemp(join(tmpdir(), 'file-ops-import-lstat-'))
    try {
      const source = join(external, '条目.md')
      await writeFile(source, '外部内容', 'utf-8')
      // existsSync 预检通过后，异步 lstat 身份复核遇到拒绝（权限/占用）→ catch 归一为目标目录不存在
      ctl.lstatRule = { suffix: posixOf(join(cwd, destName)), nth: 1, mode: 'denied', count: 0 }
      await expect(importExternalEntries(cwd, destName, [source])).rejects.toThrow('目标目录不存在')
    } finally {
      resetCtl()
      await rmWithRetry(external)
    }
  })

  it('importExternalEntries：cp 失败按 entryOpErrors 归一中文原因并记入 errors', async () => {
    const destName = '导入目标'
    await mkdir(join(cwd, destName), { recursive: true })
    const external = await mkdtemp(join(tmpdir(), 'file-ops-import-cp-'))
    try {
      const source = join(external, '条目.md')
      await writeFile(source, '外部内容', 'utf-8')
      ctl.failCpOnce = errno('EEXIST')
      const result = await importExternalEntries(cwd, destName, [source])
      expect(result.entries).toEqual([])
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]!.sourcePath).toBe(source)
      expect(result.errors[0]!.reason).toBe(C().uiMessages.entryOpErrors.EEXIST)
      expect(existsSync(join(cwd, destName, '条目.md'))).toBe(false)
    } finally {
      resetCtl()
      await rmWithRetry(external)
    }
  })
})
