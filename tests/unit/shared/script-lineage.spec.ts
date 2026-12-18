// 剧本血缘状态单测：同步/过期/缺失/未记录版本与指纹前缀比较。
import { describe, it, expect } from 'vitest'
import { scriptLineageRefStatus, scriptLineageLabel } from '../../../src/shared/script-lineage'

describe('script-lineage', () => {
  it('记录指纹与当前指纹一致 → 已同步；前缀匹配同样成立', () => {
    expect(scriptLineageRefStatus({ path: '正文/0001.txt', hash: '9f2c8a1d' }, '9f2c8a1d').state).toBe('in-sync')
    expect(scriptLineageRefStatus({ path: '正文/0001.txt', hash: '9f2c8a1d' }, '9f2c8a1dff').state).toBe('in-sync')
    expect(scriptLineageRefStatus({ path: '正文/0001.txt', hash: '9F2C8A1D' }, '9f2c8a1d').state).toBe('in-sync')
  })

  it('记录指纹与当前指纹不一致 → 源已更新', () => {
    expect(scriptLineageRefStatus({ path: '正文/0001.txt', hash: '9f2c8a1d' }, 'a4b7e210').state).toBe('stale')
  })

  it('源文件读不到 → 文件缺失（无指纹也优先判缺失）；未记录指纹 → 未记录版本', () => {
    expect(scriptLineageRefStatus({ path: '正文/0001.txt', hash: '9f2c8a1d' }, null).state).toBe('missing')
    expect(scriptLineageRefStatus({ path: '正文/0001.txt', hash: '' }, null).state).toBe('missing')
    expect(scriptLineageRefStatus({ path: '正文/0001.txt', hash: '' }, '9f2c8a1d').state).toBe('unknown')
  })

  it('展示文案', () => {
    expect(scriptLineageLabel('in-sync')).toBe('已同步')
    expect(scriptLineageLabel('stale')).toBe('源已更新')
    expect(scriptLineageLabel('missing')).toBe('文件缺失')
    expect(scriptLineageLabel('unknown')).toBe('未记录版本')
  })
})
