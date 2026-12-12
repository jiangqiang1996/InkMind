/**
 * EditorLayout 注入 key 单元契约（src/renderer/components/editor/injection-keys.ts）
 *
 * 消费面在组件层（EditorLayout provide / FileTreeNode inject），组件单测管不到；
 * 此处钉住 key 的形态契约：单一 Symbol 标识，provide/inject 双方经同一引用匹配。
 */
import { describe, expect, it } from 'vitest'
import { CATALOG_DESCRIPTIONS_KEY } from '@/renderer/components/editor/injection-keys'

describe('CATALOG_DESCRIPTIONS_KEY', () => {
  it('是 Symbol 注入 key（提供方与注入方经同一引用匹配，不靠字符串约定）', () => {
    expect(typeof CATALOG_DESCRIPTIONS_KEY).toBe('symbol')
    expect(String(CATALOG_DESCRIPTIONS_KEY)).toContain('catalogDescriptions')
  })
})
