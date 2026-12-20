// 技能脚本路径参数裁决（内置 run_skill_script 与外部驱动模式共用）
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { authorizeSkillScriptPath } from '../../../src/main/agent/skill-script-access.js'
import { SkillScriptBoundaryError } from '../../../src/main/agent/skill-script-runner.js'
import { rmWithRetry } from '../../helpers/cleanup'

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-skill-access-'))
  await mkdir(join(cwd, '资料库'), { recursive: true })
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(cwd, '剧本'), { recursive: true })
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  await writeFile(join(cwd, '资料库', '参考.md'), '内容', 'utf-8')
  await writeFile(join(cwd, '正文', '0001-开端.txt'), '正文', 'utf-8')
  await writeFile(join(cwd, '剧本', '0001-夜雨.script'), '〔集〕第1集 夜雨\n', 'utf-8')
  await writeFile(join(cwd, '.inkmind', 'settings.yaml'), 'x', 'utf-8')
})

afterEach(async () => {
  await rmWithRetry(cwd)
})

describe('authorizeSkillScriptPath', () => {
  it('工作空间内普通文件按读写放行', () => {
    expect(() => authorizeSkillScriptPath(cwd, '资料库/参考.md', 'read')).not.toThrow()
    expect(() => authorizeSkillScriptPath(cwd, '资料库/参考.md', 'write')).not.toThrow()
  })

  it('越界路径拒绝', () => {
    expect(() => authorizeSkillScriptPath(cwd, '../outside.txt', 'read')).toThrow(SkillScriptBoundaryError)
  })

  it('.inkmind 配置目录读写都拒绝（大小写与尾随点变体同口径）', () => {
    expect(() => authorizeSkillScriptPath(cwd, '.inkmind/settings.yaml', 'read')).toThrow(SkillScriptBoundaryError)
    expect(() => authorizeSkillScriptPath(cwd, '.INKMIND./settings.yaml', 'write')).toThrow(SkillScriptBoundaryError)
  })

  it('写模式拒绝正文 .txt（读模式放行）', () => {
    expect(() => authorizeSkillScriptPath(cwd, '正文/0001-开端.txt', 'write')).toThrow(/正文/)
    expect(() => authorizeSkillScriptPath(cwd, '正文/0001-开端.txt', 'read')).not.toThrow()
  })

  it('写模式拒绝剧本/ .script（新旧目录口径一致，读模式放行）', () => {
    expect(() => authorizeSkillScriptPath(cwd, '剧本/0001-夜雨.script', 'write')).toThrow(/剧本/)
    expect(() => authorizeSkillScriptPath(cwd, '剧本/0001-夜雨.script', 'read')).not.toThrow()
    expect(() => authorizeSkillScriptPath(cwd, '资料库/来源参考/剧本/0001-夜雨.script', 'write')).toThrow(/剧本/)
  })
})
