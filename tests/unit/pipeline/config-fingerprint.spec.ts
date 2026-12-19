// 配置指纹路径与真实读取路径一致：代理/绑定文件位于 .inkmind/agents/，模型/人设位于 .inkmind/ 根。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compilePlan } from '../../../src/main/pipeline/compile.js'
import { pipelineConfigPaths } from '../../../src/main/pipeline/config-paths.js'
import type { PipelineBlock, PipelineDefinition } from '../../../src/shared/types/pipeline.js'

let cwd: string

const definition = (blocks: PipelineBlock[]): PipelineDefinition => ({
  id: 'p1', novelId: 'n1', name: '配置指纹', blocks,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})

const task = (): PipelineBlock => ({
  kind: 'task', id: 'a', goal: '做点事', agentId: 'writer', writes: ['资料库/a.md'],
})

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-config-fp-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('流水线配置指纹路径', () => {
  it('按实际目录拆分根配置与 agents 子目录配置', () => {
    const agentDir = join(cwd, '.inkmind')
    expect(pipelineConfigPaths(agentDir)).toEqual({
      modelsFile: join(agentDir, 'models.json'),
      modelBindingsFile: join(agentDir, 'model-bindings.json'),
      agentPresetsFile: join(agentDir, 'agent-presets.yml'),
      customAgentsFile: join(agentDir, 'agents', 'custom-agents.json'),
      toolBindingsFile: join(agentDir, 'agents', 'tool-bindings.json'),
      skillBindingsFile: join(agentDir, 'agents', 'skill-bindings.json'),
    })
  })

  it('修改 agents 子目录下的代理/工具/技能绑定会改变单元指纹，错误根路径不干扰', async () => {
    const agentDir = join(cwd, '.inkmind')
    await mkdir(join(agentDir, 'agents'), { recursive: true })
    const fingerprint = async (): Promise<string> => {
      const compiled = await compilePlan(definition([task()]), cwd, undefined, { agentDir })
      return compiled.plan.units[0]!.fingerprint
    }
    const base = await fingerprint()

    await writeFile(join(agentDir, 'agents', 'custom-agents.json'), JSON.stringify({ agents: [] }), 'utf-8')
    const withAgents = await fingerprint()
    expect(withAgents).not.toBe(base)

    // 旧的错误拼接位置不应参与指纹（放一个伪造文件不得造成变化）
    await writeFile(join(agentDir, 'custom-agents.json'), JSON.stringify({ agents: [{ id: 'ghost' }] }), 'utf-8')
    expect(await fingerprint()).toBe(withAgents)

    await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: { writer: ['read'] } }), 'utf-8')
    const withTools = await fingerprint()
    expect(withTools).not.toBe(withAgents)

    await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: { writer: ['x'] }, disabled: [] }), 'utf-8')
    const withSkills = await fingerprint()
    expect(withSkills).not.toBe(withTools)

    await writeFile(join(agentDir, 'agent-presets.yml'), 'system-prompt: []\n', 'utf-8')
    expect(await fingerprint()).not.toBe(withSkills)
  })
})
