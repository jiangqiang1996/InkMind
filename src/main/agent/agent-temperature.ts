// 代理采样温度 → 每次模型请求的唯一注入点。
//
// 走官方 agent/request waterfall（dsh-agent-loop 的请求配置替换通道，与官方
// installModelSelection 同一模式）：waterfall 的返回值就是 LlmCallConfig，
// 随后经 dsh-llm prepareCall 原样落到线协议请求体（openai-completions /
// openai-responses 直接下发 temperature；anthropic-messages 在开启深度思考或
// 模型不接受该字段时由上游丢弃；deepseek-native 在 thinking 模式下忽略其值）。
//
// 本模块只裁 temperature 一个维度（shared/model-temperature applyRequestTemperature），
// provider/model/reasoningEffort 等字段原样保留，因此与官方 selection 监听的注册顺序无关。
//
// 为什么未设置也要挂监听：resume 后的种子配置取自上一轮持久化的请求头，
// 不删键就会让用户已取消的温度复活。删键是契约，不是可选优化。
import type { Context } from '@deepseek-ai/cordis'
import { applyRequestTemperature } from '../../shared/model-temperature.js'

/** 把该代理的采样温度挂进 ctx 的每次模型请求；temperature 为 undefined = 不注入（并删掉旧值）。 */
export function installAgentTemperature(agentCtx: Context, temperature: number | undefined): void {
  agentCtx.on('agent/request', async (_payload, next) => {
    const resolved = await next()
    return applyRequestTemperature(resolved, temperature)
  })
}
