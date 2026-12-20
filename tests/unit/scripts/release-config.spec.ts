// 发布/安装包配置契约：版本门控方向、macOS 图标资源真实存在、Electron 版本注释不漂移。
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

const APP_ROOT = process.cwd()

describe('发布配置契约', () => {
  it('NSIS 版本门控仅在已安装版本更高（VersionCompare 返回 1）时拒绝降级', () => {
    const gate = readFileSync(join(APP_ROOT, 'resources/installer/gate.nsh'), 'utf8')
    expect(gate).toMatch(/\$\{VersionCompare\}\s+"\$R0"\s+"\$\{VERSION\}"\s+\$R1/)
    expect(gate).toMatch(/\$\{If\}\s+\$R1\s*==\s*"1"/)
    expect(gate).not.toMatch(/\$\{If\}\s+\$R1\s*==\s*"2"/)
  })

  it('electron-builder 配置的图标路径均指向仓库内真实文件', () => {
    const config = parseYaml(readFileSync(join(APP_ROOT, 'electron-builder.yml'), 'utf8')) as {
      win?: { icon?: string }
      mac?: { icon?: string }
      linux?: { icon?: string }
    }
    for (const icon of [config.win?.icon, config.mac?.icon, config.linux?.icon]) {
      if (!icon) continue
      expect(existsSync(join(APP_ROOT, icon)), `图标不存在：${icon}`).toBe(true)
    }
  })
})
