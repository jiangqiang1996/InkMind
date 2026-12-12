// 工作空间记忆注入（全局 + 项目级 AGENTS.md）的官方插件实测：
// 主进程用 dshHome = 工作空间根、projectRootMarkers = ['.inkmind'] 挂载 agent-instructions，
// 本用例直接调用官方发现/渲染入口，确认「全局记忆 + 项目记忆」都会进入模型可见上下文。
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions'
import { INKMIND_DIR } from '../../src/shared/protocol.js'

let workspaceRoot = ''

afterEach(async () => {
  if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
  workspaceRoot = ''
})

describe('AGENTS.md 注入（全局记忆 × 项目记忆）', () => {
  it('工作空间根全局指令与小说目录项目指令一并进入基线上下文，项目级更具体', async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-instructions-'))
    const novelDir = join(workspaceRoot, 'nv-1')
    await mkdir(join(workspaceRoot, INKMIND_DIR), { recursive: true })
    await mkdir(join(novelDir, INKMIND_DIR), { recursive: true })
    await writeFile(join(workspaceRoot, 'AGENTS.md'), '# 全局记忆\n\n- 全局约定：简体中文。\n', 'utf-8')
    await writeFile(join(novelDir, 'AGENTS.md'), '# 项目记忆\n\n- 本书约定：第一人称。\n', 'utf-8')

    const text = await loadBaselineInstructions({
      cwd: novelDir,
      dshHome: workspaceRoot,
      projectRootMarkers: [INKMIND_DIR],
      maxBytes: 65_536,
    })

    const content = text!.text
    expect(content).toContain('全局记忆')
    expect(content).toContain('项目记忆')
    // 官方渲染口径：宽泛 → 具体，更具体的指令排在后面
    expect(content.indexOf('全局记忆')).toBeLessThan(content.indexOf('项目记忆'))
    expect(content).toContain('More specific instructions take precedence')
  })

  it('项目级缺失时只注入全局；两级都缺失时不注入任何内容', async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-instructions-'))
    const novelDir = join(workspaceRoot, 'nv-2')
    await mkdir(join(workspaceRoot, INKMIND_DIR), { recursive: true })
    await mkdir(join(novelDir, INKMIND_DIR), { recursive: true })
    await writeFile(join(workspaceRoot, 'AGENTS.md'), '# 只有全局\n', 'utf-8')

    const globalOnly = await loadBaselineInstructions({
      cwd: novelDir,
      dshHome: workspaceRoot,
      projectRootMarkers: [INKMIND_DIR],
      maxBytes: 65_536,
    })
    expect(globalOnly!.text).toContain('只有全局')

    await rm(join(workspaceRoot, 'AGENTS.md'))
    const empty = await loadBaselineInstructions({
      cwd: novelDir,
      dshHome: workspaceRoot,
      projectRootMarkers: [INKMIND_DIR],
      maxBytes: 65_536,
    })
    expect(empty).toBeUndefined()
  })
})
