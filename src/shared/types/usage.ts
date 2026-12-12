export type UsageFeature = 'chat' | 'floating' | 'rewrite' | 'consistency' | 'global-assistant' | 'pipeline'
export type UsageGroupBy = 'day' | 'month' | 'feature' | 'model' | 'provider' | 'novel' | 'agent'
export interface UsageQuery { startMs:number; endMs:number; scope:'all'|'workspace'|'novel'|'agent'; scopeId?:string; groupBy:UsageGroupBy[] }
export interface UsageSummary { key:string; count:number; usage:{input:number;output:number;cacheRead:number} }
/** 用量台账记录。归属字段 parentAgentId / delegatedByAgentId / taskId 恒为 null：
 *  子代理委派链与任务归属当前未采集（唯一生产点写 null），统计维度仅 day/month/feature/model/provider/novel/agent；
 *  按这三者分组或筛选前需先实现采集，勿据字段名假设数据已就位 */
export interface UsageRecord {
  id: string; at: number; feature: UsageFeature; agentId: string | null; parentAgentId: string | null; delegatedByAgentId: string | null
  novelId: string | null; workspaceId: string | null; sessionId: string; taskId: string | null; provider: string; model: string
  usage: { input: number; output: number; cacheRead: number }; source: 'provider' | 'estimated'
}
