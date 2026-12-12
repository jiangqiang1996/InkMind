import { describe, expect, it } from 'vitest'
import { readChatDraft, writeChatDraft } from '@/renderer/utils/chat-drafts'

describe('chat-drafts：未发送草稿槽', () => {
  it('未写入的槽位返回空串', () => {
    expect(readChatDraft('empty')).toBe('')
  })

  it('按槽位隔离读写，覆盖写取最后一次', () => {
    writeChatDraft('novel-chat', '第一版')
    writeChatDraft('global-assistant', '另一宿主')
    writeChatDraft('novel-chat', '第二版')
    expect(readChatDraft('novel-chat')).toBe('第二版')
    expect(readChatDraft('global-assistant')).toBe('另一宿主')
  })

  it('写入空串即删除条目（删除幂等）', () => {
    writeChatDraft('k', '内容')
    writeChatDraft('k', '')
    expect(readChatDraft('k')).toBe('')
    writeChatDraft('k', '')
    expect(readChatDraft('k')).toBe('')
  })
})
