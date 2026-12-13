// 文件产出规则提示词（会话系统提示的唯一生成点）。
// 文案取值真源 defaults/constants.json fileOutputInstructions（chat/pipeline/bodyWhole 三段）；
// main 侧禁止模块顶层调用 C()，消费方经本文件的惰性函数在使用点读取。
//
// 注入纪律（与「未授权工具对代理完全不可见」同一契约）：本模块产出的文本不得提及其未授权的
// 工具——write 未授权即整段不注入；chapter_write 未授权即整篇正文规则不注入。调用方必须在
// 工具面裁决完成后才能生成文本（dsh-runtime 在 allowedTools 解析后统一注入，调用方不再自行拼装）。

import { C } from '../../shared/app-config.js'

/** 右侧对话文件产出指令：有交互用户，路径不明确时先向用户确认而非猜测。 */
export function chatFileOutputInstruction(): string {
  return C().fileOutputInstructions.chat
}

/** 流水线阶段文件产出指令：无交互用户，路径不明确时取唯一可推断路径而非回问。 */
export function pipelineFileOutputInstruction(): string {
  return C().fileOutputInstructions.pipeline
}

/**
 * 按会话实际工具面生成文件产出规则（空串 = 不注入）。
 * 规则：write 未授权时连「write 工具」这个名词都不得出现；chapter_write 已授权时追加
 * 整篇正文写入规则（流水线 / 右侧对话 / 浮窗三个宿主共用本出口，保证同一套写法口径）；
 * readBeforeWrite 为真且 read 已授权时追加「覆写既有文件前先读」规则——写入基线取模型
 * 最近一次观察到的内容，未读过的既有文件会被拦下（官方 FS_NOT_OBSERVED 同口径），
 * 提示词必须与这道闸门同口径；调用方只在闸门真实存在的车道（对话直写车道的观察台账）
 * 传该开关，流水线/委派车道无此闸门，注入即与事实相悖。
 */
export function fileOutputInstructionFor(
  feature: string | undefined,
  allowedTools: readonly string[],
  options: { readBeforeWrite?: boolean } = {},
): string {
  const allowed = new Set(allowedTools)
  if (!allowed.has('write')) return ''
  const parts: string[] = [feature === 'pipeline' ? pipelineFileOutputInstruction() : chatFileOutputInstruction()]
  if (options.readBeforeWrite === true && allowed.has('read')) parts.push(C().fileOutputInstructions.readBeforeWrite)
  if (allowed.has('chapter_write')) parts.push(C().fileOutputInstructions.bodyWhole)
  if (allowed.has('script_write')) parts.push(C().fileOutputInstructions.scriptWhole)
  return parts.join('\n')
}
