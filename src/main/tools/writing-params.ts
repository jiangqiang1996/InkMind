// 宿主内置工具 writing_params：读取当前生效写作参数（章节字数区间 + 短剧三区间）。
//
// 这是提示词「零变量」后的唯一读取入口：AGENTS.md / 技能正文 / 脚本不再从系统提示拿区间，
// 需要时调用本工具。数据源 = settings.yaml 的 inkmind-writing 段（readWritingParams 统一
// 归一化，落盘缺失/非法逐项回退出厂默认值）。UI 变量编辑与章节写入核对共用同一份值。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readWritingParams } from '../settings/runtime-settings.js'

export function createWritingParamsTool() {
  return defineTool({
    name: 'writing_params',
    description: '读取当前生效写作参数，返回 JSON：{ chapterWords, screenplay: { seconds, words, scenes } }（均为「下限-上限」字符串）。'
      + 'chapterWords = 章节字数区间；screenplay.seconds / words / scenes = 短剧单集时长（秒）/ 单集字数 / 单集场数。'
      + '触发条件：撰写/改写章节正文前确认字数区间，写剧本前确认短剧区间，或用户询问当前写作参数时。'
      + '参数由用户在「设置 → 模型工具 → 写作参数」中配置；本工具只读，不要尝试修改。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() {
      return JSON.stringify(await readWritingParams())
    },
  })
}
