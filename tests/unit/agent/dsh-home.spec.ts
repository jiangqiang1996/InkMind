/**
 * dsh 主目录钉住点（agent/dsh-home）单测：
 *
 * 契约：dsh 主目录 = 工作空间根，且必须在**引导最早期**钉住——
 * profile、档位声明与用户插件目录都挂在它下面；引导前钉住可避免启动环境里的旧
 * DSH_HOME 把配置读写劈到两份目录。故此处钉住点是「早」与「唯一」两件事。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { pinDshHome } from '../../../src/main/agent/dsh-home.js'

describe('dsh 主目录钉住（pinDshHome）', () => {
  let original: string | undefined

  beforeEach(() => {
    original = process.env.DSH_HOME
  })

  afterEach(() => {
    if (original === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = original
  })

  it('钉到工作空间根（环境变量随之改写）', () => {
    process.env.DSH_HOME = 'C:\\旧的环境目录'
    expect(pinDshHome('C:\\工作空间')).toBe('C:\\工作空间')
    expect(process.env.DSH_HOME).toBe('C:\\工作空间')
  })

  it('幂等：重复钉住同一根不产生副作用', () => {
    pinDshHome('C:\\工作空间')
    expect(pinDshHome('C:\\工作空间')).toBe('C:\\工作空间')
    expect(process.env.DSH_HOME).toBe('C:\\工作空间')
  })

  it('未配置工作空间时不改动环境（交由 harness 引导期处理）', () => {
    process.env.DSH_HOME = 'C:\\旧的环境目录'
    expect(pinDshHome(null)).toBeNull()
    expect(pinDshHome(undefined)).toBeNull()
    expect(pinDshHome('')).toBeNull()
    expect(pinDshHome('   ')).toBeNull()
    expect(process.env.DSH_HOME).toBe('C:\\旧的环境目录')
  })

  it('首尾空白不进入路径（工作空间根是真实路径，不是「 带空格 」）', () => {
    expect(pinDshHome('  C:\\工作空间  ')).toBe('C:\\工作空间')
    expect(process.env.DSH_HOME).toBe('C:\\工作空间')
  })
})
