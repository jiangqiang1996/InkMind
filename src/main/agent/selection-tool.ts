// 当前选区读取工具 get_selection。
//
// 选区快捷操作曾把选中文本以 {selection} 占位符替换进提示词；提示词零变量后改为：
// 快捷操作只发送静态动作指令，模型调用本工具读取当前会话绑定的选区文本与行号。
// 选区在会话装配期由宿主写入 AgentIdentity.selection（浮窗/编辑器快捷操作同源），
// 本工具只读该镜像，不重新访问编辑器状态。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { getAgentIdentity } from './dsh-tools.js'

/** 与 dsh-tools 内工具同一错误协议：所有失败都以模型可读文本返回，不抛裸栈 */
function result(value: unknown): string {
  return JSON.stringify(value)
}

export function createGetSelectionTool() {
  return defineTool({
    name: 'get_selection',
    description: '读取用户当前在编辑器里选中的文本与起止行号。触发条件：用户使用选区快捷操作（润色/扩写/压缩/重写/续写/章末钩子/伏笔等），或说「处理这段/选中的内容/我选中的部分」等指向当前选区时，必须先调用本工具取得真实选区，不要猜测或改用当前文件全文。没有可用选区时返回 dataUsable=false，此时向用户确认要处理的内容。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(_args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return result({ dataUsable: false, reason: 'session_uninitialized', message: '会话未初始化，无法读取选区' })
      const selection = identity.selection
      if (!selection || selection.text.length === 0) {
        return result({
          dataUsable: false,
          reason: 'no_selection',
          message: '用户当前没有选中任何文本。必须向用户确认要处理的内容，不要自行挑选范围。',
        })
      }
      return result({
        dataUsable: true,
        text: selection.text,
        range: selection.range ? { startLine: selection.range.startLine, endLine: selection.range.endLine } : undefined,
      })
    },
  })
}
