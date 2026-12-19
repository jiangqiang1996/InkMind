export interface ModelGatewaySettings {
  enabled: boolean
  providerId: string
  modelId: string
  requireAuth: boolean
  lan: boolean
  port: number
}

export type ModelGatewayReason = 'granted' | 'disabled' | 'inactive' | 'invalid' | 'listen-failed'

export interface ModelGatewayState {
  settings: ModelGatewaySettings
  reason: ModelGatewayReason
  online: boolean
  host: string
  port: number
  endpoint: string
  lanEndpoints: string[]
  key: string
  model: { id: string; name: string } | null
  error: string
}
