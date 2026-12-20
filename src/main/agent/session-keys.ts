// dsh 持久会话 ID 契约的单一来源（叶子模块：无任何依赖，供 session-manager 与
// 工作空间级 chat 能力等不经 session-manager 状态机的车道共用同一派生，避免装配环）。
//
// `inkmind:${novelId}::${historyKey}`；historyKey = 渲染层 sessionId 或
// agent:/floating:/rewrite:/chat-capability:/batch: 派生键（前缀真源 constants paths 段）。
// historyKey 家族不得交叉：跨车道共用同一键会让两条会话流互相 resume 到对方上下文。
// batch: 会话键每次批量唯一且用后即剪（不保留句柄、不落持久台账），不与普通会话共享上下文。
export function persistentSessionId(novelId: string, historyKey: string): string {
  return `inkmind:${novelId}::${historyKey}`
}
