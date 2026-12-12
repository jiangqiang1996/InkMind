// 15-logging IPC：渲染层日志转发（主进程统一落盘到工作空间 logs/）。
// 契约：任何非法负载都以 { success:false, reason } 返回，绝不抛 IPC rejection
// （渲染层 console 钩子在任意页面生命周期内转发日志，rejection 会变成未捕获异常二次污染日志）
import { ipcMain } from 'electron'
import { C, compiledRegex } from '../../shared/app-config.js'
import { logRenderer } from '../logger.js'

export function registerLoggingIpc(): void {
  // EP-15 log:renderer-write：渲染层 console 钩子转发的日志写入
  ipcMain.handle(C().ipcChannels.LOG_RENDERER_WRITE, (_event, data: unknown) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { success: false, reason: '日志参数无效' }
    }
    const input = data as Record<string, unknown>
    // 与 preload 契约一致（message: string）：非字符串负载直接拒绝，
    // 防止深层大对象经 coerceToString 序列化后绕过 validation.logMessageMaxLength 防护。
    // message 有意允许换行：渲染层 ErrorBoundary / main.ts forwardLog 转发多行错误堆栈
    // （截断后仍需保留完整调用链，单行化会破坏堆栈可读性）——伪造防护仅约束 source 字段
    //（见 logSourceForbiddenPattern：source 是 scope 标识，多行/NUL 分隔的 source 可在落盘日志中伪造
    // 格式完整的假日志行），message 本体即使多行也落在真实时间戳+scope 行内，
    // 后续行无行首时间戳格式，阅读/解析工具不会误判为独立条目
    if (typeof input.message !== 'string') {
      return { success: false, reason: '日志内容无效' }
    }
    if (input.message.length > C().validation.logMessageMaxLength) {
      return { success: false, reason: '日志消息超长' }
    }
    const source = input.source
    if (source !== undefined && (typeof source !== 'string' || !source.trim() || source.length > C().validation.logSourceMaxLength || compiledRegex(C().validation.logSourceForbiddenPattern).test(source))) {
      return { success: false, reason: '日志来源无效' }
    }
    // logRenderer 内置级别白名单与消息安全转字符串；返回 false 即级别非法，不落盘
    if (!logRenderer(input)) {
      return { success: false, reason: '日志级别无效' }
    }
    return { success: true }
  })
}
