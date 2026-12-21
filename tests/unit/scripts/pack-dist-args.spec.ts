// 打包驱动参数校验（scripts/pack/dist.mjs）：错误参数必须在昂贵构建/创建日志前 fail-closed，
// 避免构建机先跑完整 fetch/build 才报参数错（子进程直接执行真实脚本，只走前置校验分支）。
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const SCRIPT = join(process.cwd(), 'scripts', 'pack', 'dist.mjs')

function runDist(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    timeout: 30_000,
  })
}

describe('pack/dist.mjs 参数校验 fail-closed', () => {
  it('--dir 与 --arch 互斥：退出码 1 并给出中文原因', () => {
    const result = runDist(['--dir', '--arch=x64'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--dir 与 --arch 互斥')
  })

  it('--dir 与口味位置参数互斥', () => {
    const result = runDist(['--dir', 'win', 'zip'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--dir 与口味/目标互斥')
  })

  it('未知平台 / 未知口味 / 未知架构在构建前拒绝', () => {
    const unknownPlatform = runDist(['windows'])
    expect(unknownPlatform.status).toBe(1)
    expect(unknownPlatform.stderr).toContain('平台 "windows" 的 pack.config.json 条目无效')

    const unknownFlavor = runDist(['win', 'nope'])
    expect(unknownFlavor.status).toBe(1)
    expect(unknownFlavor.stderr).toContain('无口味 "nope"')

    const unknownArch = runDist(['win', 'zip', '--arch=ia32'])
    expect(unknownArch.status).toBe(1)
    expect(unknownArch.stderr).toContain('无架构 ia32')
  })

  it('旗标缺值：退出码 1 并提示等号形态', () => {
    const result = runDist(['win', 'zip', '--arch', '--target=zip'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--arch 未给出取值')
  })
})
