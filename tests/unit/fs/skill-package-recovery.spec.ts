// 技能包原子替换崩溃窗口自愈（replaceSkillPackage）：崩溃留下的内部备份恢复与中间目录清理。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replaceSkillPackage } from '../../../src/main/fs/workspace-seed'
import { rmWithRetry } from '../../helpers/cleanup'

vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app unavailable') },
    getAppPath: () => { throw new Error('electron app unavailable') },
  },
}))

// node:fs/promises 部分 mock：readdir/rm 按用例受控失败（默认委托真实实现），
// 驱动「残留目录扫描失败」与「内部残留清理失败」两处降级 catch。
const fsp = vi.hoisted(() => ({ real: null as unknown as typeof import('node:fs/promises') }))
const { mockReaddir, mockRm } = vi.hoisted(() => ({ mockReaddir: vi.fn(), mockRm: vi.fn() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  fsp.real = actual
  mockReaddir.mockImplementation((...args: Parameters<typeof actual.readdir>) => actual.readdir(...args))
  mockRm.mockImplementation((...args: Parameters<typeof actual.rm>) => actual.rm(...args))
  return { ...actual, readdir: mockReaddir, rm: mockRm }
})

let root = ''
let skillsDir = ''
let source = ''

beforeEach(async () => {
  mockReaddir.mockReset()
  mockReaddir.mockImplementation((...args: Parameters<typeof fsp.real.readdir>) => fsp.real.readdir(...args))
  mockRm.mockReset()
  mockRm.mockImplementation((...args: Parameters<typeof fsp.real.rm>) => fsp.real.rm(...args))
  root = await mkdtemp(join(tmpdir(), 'inkmind-skill-recovery-'))
  skillsDir = join(root, '.inkmind', 'skills')
  await mkdir(skillsDir, { recursive: true })
  source = join(root, 'bundle', 'demo-skill')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'SKILL.md'), '# 出厂新版', 'utf-8')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(root)
})

describe('replaceSkillPackage 崩溃窗口自愈', () => {
  it('目标缺失且存在内部备份时先恢复旧包，再继续完成替换', async () => {
    const target = join(skillsDir, 'demo-skill')
    const backupUuid = '11111111-1111-4111-8111-111111111111'
    const backup = `${target}.bak-${backupUuid}`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'SKILL.md'), '# 崩溃前旧版', 'utf-8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await replaceSkillPackage(root, source, target)
    expect(warn.mock.calls.some(call => String(call[0]).includes('已恢复被中断替换的技能包'))).toBe(true)
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 出厂新版')
    expect((await readdir(skillsDir)).filter(name => name !== 'demo-skill')).toEqual([])
  })

  it('目标存在且残留内部临时/备份目录时清理残留并替换为目标内容', async () => {
    const target = join(skillsDir, 'demo-skill')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), '# 旧版', 'utf-8')
    const uuid = '22222222-2222-4222-8222-222222222222'
    const backup = `${target}.bak-${uuid}`
    const temp = `${target}.tmp-${uuid}`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'SKILL.md'), '# 旧备份', 'utf-8')
    await mkdir(temp, { recursive: true })
    await writeFile(join(temp, 'SKILL.md'), '# 半截临时', 'utf-8')
    await replaceSkillPackage(root, source, target)
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 出厂新版')
    expect(existsSync(backup)).toBe(false)
    expect(existsSync(temp)).toBe(false)
  })

  it('技能目录 readdir 失败时按无残留处理，替换流程照常完成', async () => {
    const target = join(skillsDir, 'demo-skill')
    mockReaddir.mockRejectedValueOnce(Object.assign(new Error('EACCES: 读取技能目录失败'), { code: 'EACCES' }))

    await replaceSkillPackage(root, source, target)

    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 出厂新版')
  })

  it('内部残留清理失败留痕告警，不阻断后续替换', async () => {
    const target = join(skillsDir, 'demo-skill')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), '# 旧版', 'utf-8')
    const uuid = '33333333-3333-4333-8333-333333333333'
    const staleBackup = `${target}.bak-${uuid}`
    await mkdir(staleBackup, { recursive: true })
    await writeFile(join(staleBackup, 'SKILL.md'), '# 旧残留', 'utf-8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // recover 阶段清理残留备份的第一次 rm 拒绝：catch 留痕后继续，不阻断主替换
    mockRm.mockRejectedValueOnce(Object.assign(new Error('EBUSY: 残留目录被占用'), { code: 'EBUSY' }))

    await replaceSkillPackage(root, source, target)

    expect(warn.mock.calls.some(call => String(call[0]).includes('技能内部残留清理失败'))).toBe(true)
    expect(existsSync(staleBackup)).toBe(true)
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 出厂新版')
  })
})
