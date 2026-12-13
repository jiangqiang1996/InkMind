// 提示词变量「只留字面量」策略（InkMind 不支持任何提示词变量获取）。
//
// 官方 @deepseek-ai/dsh-system-prompt 在渲染阶段把 `{{name}}` 严格插值为已注册变量：
// AGENTS.md 以 context 形式注入、persona 的 prefix/suffix 以 section 形式注入，两者都会
// 走同一套插值。InkMind 不注册任何自有提示词变量，也不允许作者在 AGENTS.md、人设、
// 技能正文或脚本里靠变量取运行时事实；需要数据一律调用工具。
//
// 做法：在 system-prompt/assemble waterfall 的最外层等所有贡献方装配完成后，扫描最终
// sections/contexts 中出现的合法 `{{name}}` 引用，把同名字段的值设成 `{{name}}` 字面量。
// 官方插值器对新值不再递归扫描，因此渲染结果原样保留，未知变量也不会抛错。
//
// 不做文本改写：不破坏用户原文，不影响官方工具文档里 `interpolate: false` 的段。

/** 官方变量名语法（dsh-system-prompt VARIABLE_NAME 的镜像）：小写字母开头，允许小写/数字/下划线 */
const PROMPT_VARIABLE = /\{\{([a-z][a-z0-9_]*)\}\}/g

/** prompt-literal 只依赖官方 assembly 的最小可写形状（便于单测与未来官方字段扩展） */
export interface PromptAssemblyLike {
  sections: ReadonlyArray<{ readonly text: string }>
  contexts: ReadonlyArray<{ readonly text: string }>
  variables: Record<string, string | undefined>
}

/** 扫描所有段/上下文，把 `{{name}}` 引用的变量值固定成同名字面量。 */
export function literalizePromptVariables(assembly: PromptAssemblyLike): void {
  const texts = [
    ...assembly.sections.map(section => section.text),
    ...assembly.contexts.map(context => context.text),
  ]
  for (const text of texts) {
    PROMPT_VARIABLE.lastIndex = 0
    for (const match of text.matchAll(PROMPT_VARIABLE)) {
      const name = match[1]
      if (name === undefined) continue
      assembly.variables[name] = `{{${name}}}`
    }
  }
}
