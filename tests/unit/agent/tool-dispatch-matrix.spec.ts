/**
 * 57 个自研工具的 execute 入口冒烟矩阵。
 *
 * 这层不复制各工具的成功路径（各领域 spec 已覆盖业务与错误分支），只证明：
 * 每个工具定义都真的可调用（存在 execute、能在统一宿主上下文里执行并返回字符串），
 * 防止「清册里有名字、实际 execute 缺失/一调就抛 TypeError」的孤儿工具。
 * 真实成功路径证据见 docs/audit-2026-12-14-tool-skill-matrix.md 与各领域 spec。
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

import * as dshTools from '../../../src/main/agent/dsh-tools'
import { createGetSelectionTool } from '../../../src/main/agent/selection-tool'
import { createWritingParamsTool } from '../../../src/main/tools/writing-params'
import * as globalTools from '../../../src/main/agent/global-tools'
import { createGlobalCapabilityTools } from '../../../src/main/agent/global-capability-tools'
import * as renameTools from '../../../src/main/agent/rename-tools'

/** defineTool 产物的最小调用面 */
interface ExecutableTool {
  name: string
  execute: (args: Record<string, unknown>, exec: unknown) => Promise<unknown> | unknown
  parameters?: {
    properties?: Record<string, { type?: string; enum?: unknown[] }>
    required?: string[]
  }
}

/** 按工具 JSON Schema 的必填字段生成最小合法入参（只为把调用送进 execute；业务校验仍由工具自身裁决） */
function minimalArgs(tool: ExecutableTool): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  const properties = tool.parameters?.properties ?? {}
  for (const key of tool.parameters?.required ?? []) {
    const schema = properties[key] ?? {}
    if (Array.isArray(schema.enum) && schema.enum.length > 0) args[key] = schema.enum[0]
    else if (schema.type === 'number' || schema.type === 'integer') args[key] = 0
    else if (schema.type === 'boolean') args[key] = false
    else if (schema.type === 'array') args[key] = []
    else if (schema.type === 'object') args[key] = {}
    else args[key] = ''
  }
  return args
}

const tools: ExecutableTool[] = [
  dshTools.createChapterWriteTool(), dshTools.createChapterBeginTool(), dshTools.createChapterAppendTool(),
  dshTools.createChapterCommitTool(), dshTools.createChapterPatchTool(), dshTools.createChapterAbortTool(),
  dshTools.createRunSkillScriptTool(), dshTools.createGenerateImageTool(), dshTools.createCountWordsTool(),
  dshTools.createInspectBodyTool(), dshTools.createGetCurrentFileTool(), createGetSelectionTool(),
  createWritingParamsTool(), dshTools.createCheckChapterTitlesTool(), dshTools.createScriptWriteTool(),
  dshTools.createScriptPatchTool(), dshTools.createScriptInspectTool(),
  globalTools.createSaveDraftTool(), globalTools.createCreateNovelTool(), globalTools.createUpdateAppSettingsTool(),
  globalTools.createUpdateMcpConfigTool(), globalTools.createManageSkillsTool(), globalTools.createListNovelsTool(),
  globalTools.createDelegateTaskTool(), globalTools.createImportNovelTool(), globalTools.createImportPlaceTool(),
  globalTools.createImportFinishTool(), globalTools.createUpdateToolBindingsTool(), globalTools.createFactoryResetTool(),
  globalTools.createListPipelinesTool(), globalTools.createCreatePipelineTool(), globalTools.createRunPipelineTool(),
  globalTools.createPipelineStatusTool(),
  ...createGlobalCapabilityTools(),
  renameTools.createRenameScanTool(),
] as unknown as ExecutableTool[]

describe('57 个自研工具 execute 入口', () => {
  it('逐个真实调用 execute：未注册身份的会话统一返回字符串错误回执，不抛 TypeError', async () => {
    expect(tools).toHaveLength(57)
    const exec = { agent: {}, signal: new AbortController().signal }
    const failures: string[] = []
    for (const tool of tools) {
      try {
        const output = await tool.execute(minimalArgs(tool), exec)
        if (typeof output !== 'string' || output.length === 0) failures.push(`${tool.name}: 输出非字符串`)
      } catch (error) {
        // 业务前置未满足（工作空间未初始化、文件域拒绝等）属正常裁决；只有编程性错误
        // （TypeError/ReferenceError/SyntaxError）才说明 execute 接线坏了。
        if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
          failures.push(`${tool.name}: ${error.message}`)
        }
      }
    }
    expect(failures, `execute 入口失败：\n${failures.join('\n')}`).toEqual([])
  })
})
