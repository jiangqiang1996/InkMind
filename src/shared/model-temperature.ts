// 代理温度（temperature）跨进程纯逻辑（main 的请求装配与 renderer 的两个设置面板共用同一口径，
// 禁止任一侧自写判定导致「界面设置的温度」与「实际请求携带的温度」漂移）。
// 无 Electron/Node 依赖，可直接单测。
//
// 模型层：温度是**单一请求参数**，PiAi StreamOptions.temperature 一对一映射到线协议请求体
// （openai-completions / openai-responses 直接下发；anthropic-messages 在开启深度思考或
// 模型不接受该字段时由上游丢弃；deepseek-native 在 thinking 模式下接收但忽略）。
// 上游没有「该模型是否接受温度」的可用声明，故本模块只做数值合法性判定，不做能力过滤。
//
// 硬契约：
// 1. 未设置 = 不注入：请求配置里**不存在** temperature 键（区别于「注入某个默认值」）。
// 2. 取消设置必须把已经进过会话头的旧温度摘掉——resume 时种子配置来自上一轮的持久化请求头，
//    原样返回会让「已取消的温度」借种子复活，故删键是必需分支而非可选优化。
// 3. 与思考档位（shared/model-thinking）是并列的第二维度：温度不随模型绑定变化，
//    换模型/清空模型绑定都不清除它。
// 4. 协议上限是上游硬约束：Anthropic 只接受 ≤1（且扩展思考下拒收），故取值域按线协议收窄
//    （constants agents.temperature.maxByApi），保存入口与请求装配共用本模块的同一裁决。

import { C } from './app-config.js'

/**
 * 代理温度归一：有限数且落在取值域内才返回原值，其余（undefined / null / 非数字 / NaN /
 * 越界 / 越界字符串）一律 undefined = 未设置。
 * 取值域外的值是配置被手工改坏的形态：归一为未设置并交由调用方留痕，绝不放行到请求上——
 * 上游对越界温度的拒绝是泛化英文错误，会在模型调用阶段才炸。
 * 取值域每次现读（constants 快照可能被覆盖层热替换），不做模块级缓存。
 */
export function normalizeAgentTemperature(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const { min, max } = C().agents.temperature
  if (value < min || value > max) return undefined
  return value
}

/**
 * 该线协议的采样温度取值域：协议级上限（constants agents.temperature.maxByApi）优先，
 * 未声明的协议沿用全局取值域。api 未知（未绑定模型）即全局取值域。
 */
export function temperatureRangeForApi(api?: string): { min: number; max: number; step: number } {
  const range = C().agents.temperature
  const apiMax = api === undefined ? undefined : range.maxByApi?.[api]
  return { min: range.min, max: apiMax ?? range.max, step: range.step }
}

/**
 * 按协议上限收敛温度：超出即钳到该协议上限（上游对越界温度是必然的 400，
 * 保存入口与界面已先行拦截，这里是手改坏文件时的最后一道防线）。
 */
export function clampTemperatureForApi(value: number | undefined, api?: string): number | undefined {
  if (value === undefined) return undefined
  const { min, max } = temperatureRangeForApi(api)
  return Math.min(max, Math.max(min, value))
}

/**
 * 把代理温度写进一次模型请求配置（dsh agent/request waterfall 的出口）。
 * 设置为有限数 → 原值注入；未设置 → 从配置上**删除** temperature 键后返回新对象
 * （请求体里不出现该字段，供应商按自身默认行为采样）。
 * 其余字段（provider/model/reasoningEffort/maxTokens/…）原样保留：本函数只裁温度一个维度。
 * 约束取 object 而非「只含可选 temperature 的最小接口」：调用方传入的是 dsh LlmCallConfig 这类
 * 含多个必填字段的接口类型，弱类型约束会让「本就未携带 temperature」的合法调用在编译期被拒。
 */
export function applyRequestTemperature<T extends object>(config: T, temperature: number | undefined): T {
  const { temperature: _previous, ...rest } = config as T & { temperature?: number }
  return (temperature === undefined ? rest : { ...rest, temperature }) as T
}
