import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { ref, nextTick, type Ref } from 'vue'
import { useTreeSearch } from '@/renderer/composables/useTreeSearch'
import type { FileTreeNodeData } from '@shared/types'

const makeDir = (
  name: string,
  path: string,
  children: FileTreeNodeData[] = [],
  expanded = false
): FileTreeNodeData => ({ type: 'directory', name, path, children, expanded })

const makeFile = (name: string, path: string): FileTreeNodeData => ({
  type: 'file',
  name,
  path,
})

/** light KeyboardEvent-like object for the node environment */
function keyEvent(key: string, ime: { isComposing?: boolean; keyCode?: number } = {}) {
  return { key, preventDefault: vi.fn(), ...ime } as unknown as KeyboardEvent & { preventDefault: ReturnType<typeof vi.fn> }
}

const sampleTree: FileTreeNodeData[] = [
  makeDir('src', '/src', [
    makeDir('components', '/src/components', [
      makeFile('Button.vue', '/src/components/Button.vue'),
      makeFile('Modal.vue', '/src/components/Modal.vue'),
    ]),
    makeDir('composables', '/src/composables', [
      makeFile('useAuth.ts', '/src/composables/useAuth.ts'),
      makeFile('useSearch.ts', '/src/composables/useSearch.ts'),
    ]),
    makeFile('main.ts', '/src/main.ts'),
  ]),
  makeDir('tests', '/tests', [
    makeFile('app.spec.ts', '/tests/app.spec.ts'),
  ]),
  makeFile('README.md', '/README.md'),
]

describe('useTreeSearch', () => {
  let fileTree: Ref<FileTreeNodeData[]>
  let onSelect: ReturnType<typeof vi.fn<(node: FileTreeNodeData) => void>>

  beforeEach(() => {
    fileTree = ref<FileTreeNodeData[]>(JSON.parse(JSON.stringify(sampleTree)))
    onSelect = vi.fn<(node: FileTreeNodeData) => void>()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function createComposable() {
    return useTreeSearch(fileTree, onSelect)
  }

  // ── Default state ─────────────────────────────────────────

  it('has default query as empty string', () => {
    const { query } = createComposable()
    expect(query.value).toBe('')
  })


  it('has default activeIndex-driven activePath as null', () => {
    const { activePath } = createComposable()
    expect(activePath.value).toBeNull()
  })

  // ── searching 状态（经 displayTree 观察：空/纯空白查询不过滤，非空白过滤）──

  it('displayTree is unfiltered when query is only whitespace', () => {
    const { query, displayTree } = createComposable()
    query.value = '   '
    expect(displayTree.value).toEqual(sampleTree)
  })

  it('displayTree filters when query has non-whitespace', () => {
    const { query, displayTree } = createComposable()
    query.value = 'but'
    expect(displayTree.value).toHaveLength(1)
    expect(displayTree.value[0].children![0].children![0].name).toBe('Button.vue')
  })

  // ── displayTree ───────────────────────────────────────────

  it('displayTree returns full tree when not searching', () => {
    const { displayTree } = createComposable()
    expect(displayTree.value).toEqual(sampleTree)
  })

  it('displayTree filters nodes by name', () => {
    const { query, displayTree } = createComposable()
    query.value = 'Button'
    const result = displayTree.value
    expect(result).toHaveLength(1)
    expect(result[0].name).toBe('src')
    expect(result[0].children![0].name).toBe('components')
    expect(result[0].children![0].children![0].name).toBe('Button.vue')
  })

  it('displayTree filters recursively through children', () => {
    const { query, displayTree } = createComposable()
    query.value = 'useA'
    const result = displayTree.value
    expect(result).toHaveLength(1)
    expect(result[0].name).toBe('src')
    const children = result[0].children!
    expect(children).toHaveLength(1)
    expect(children[0].name).toBe('composables')
    expect(children[0].children!).toHaveLength(1)
    expect(children[0].children![0].name).toBe('useAuth.ts')
  })

  it('displayTree sets expanded=true on matching directories', () => {
    const { query, displayTree } = createComposable()
    query.value = 'compo'
    const result = displayTree.value
    expect(result).toHaveLength(1)
    // src is a directory that contains a matching child, should be expanded
    expect(result[0].expanded).toBe(true)
    // components directory matches the query, should be expanded
    const compDir = result[0].children![0]
    expect(compDir.name).toBe('components')
    expect(compDir.expanded).toBe(true)
    // composables directory also matches, should be expanded
    const compsDir = result[0].children![1]
    expect(compsDir.name).toBe('composables')
    expect(compsDir.expanded).toBe(true)
  })

  it('搜索态对过滤视图目录的 expanded 写回原树节点（展开态单一真源）', () => {
    const { query, displayTree } = createComposable()
    query.value = 'Button'
    const srcCopy = displayTree.value[0]
    // 命中路径默认展开：collectMatches 已把展开态写回原树，副本 getter 读到同一状态
    expect(srcCopy.expanded).toBe(true)

    // 消费者（行点击/方向键/搜索框 Enter）在过滤视图上折叠目录，必须落到原树节点：
    // 否则清除查询后副本消失，用户的折叠选择丢失（或出现副本与原树两份展开态）
    srcCopy.expanded = false
    expect(fileTree.value[0].expanded).toBe(false)
    expect(displayTree.value[0].expanded).toBe(false)

    // 反向展开同样直连原树
    displayTree.value[0].expanded = true
    expect(fileTree.value[0].expanded).toBe(true)
  })

  it('displayTree returns empty result when no matches', () => {
    const { query, displayTree } = createComposable()
    query.value = 'nonexistent'
    expect(displayTree.value).toEqual([])
  })

  it('displayTree is case-insensitive', () => {
    const { query, displayTree } = createComposable()
    query.value = 'button'
    expect(displayTree.value).toHaveLength(1)
    expect(displayTree.value[0].children![0].children![0].name).toBe('Button.vue')
  })

  it('displayTree includes directory whose name matches even if no children match', () => {
    const { query, displayTree } = createComposable()
    query.value = 'components'
    const result = displayTree.value
    expect(result).toHaveLength(1)
    // src doesn't match, but its child components does → src is kept as ancestor
    expect(result[0].name).toBe('src')
    // components directory matches itself; children are re-filtered and none match
    const compDir = result[0].children![0]
    expect(compDir.name).toBe('components')
    expect(compDir.expanded).toBe(true)
    // children of components (Button.vue, Modal.vue) don't match "components" → empty
    expect(compDir.children!).toHaveLength(0)
  })

  // ── watch: 命中收集（经 activePath / 方向键导航观察）──────

  it('watch collects flat matches reachable by arrow navigation', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useAuth.ts')
    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
  })

  it('watch keeps activePath on the first match when query narrows', async () => {
    const { query, activePath } = createComposable()
    query.value = 'use'
    await nextTick()
    // Narrow the query so activeIndex (0) is still valid
    query.value = 'useAuth'
    await nextTick()
    // activePath should point to the only match (index 0)
    expect(activePath.value).toBe('/src/composables/useAuth.ts')
  })

  it('watch resets activeIndex when it goes out of bounds', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    // 下移把 activeIndex 推到 1（指向 useSearch.ts）
    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
    // 收窄查询只剩 1 条匹配：activeIndex=1 越界，watch 应重置为 0 而非留空
    query.value = 'useAuth'
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useAuth.ts')
  })

  it('watch 在 query 变化时归零 activeIndex，即使旧索引仍在界内', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    // 'ts' 命中 6 项（components/useAuth/useSearch/main/tests/app.spec，'…n-t-s' 含 ts），
    // 下移一次索引 1 → useAuth.ts
    query.value = 'ts'
    await nextTick()
    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    expect(activePath.value).toBe('/src/composables/useAuth.ts')
    // 查询换代为 's'：命中 8 项（首两条为 src、components 目录），旧索引 1 未越界，
    // 但候选列表已整体换代——必须归零回到首个命中 src，而非停在旧位置的 components
    query.value = 's'
    await nextTick()
    expect(activePath.value).toBe('/src')
  })

  it('watch 在仅 fileTree 刷新时保留导航位置', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
    // 后台整树替换（mergeExpandedState 产出新数组，内容与查询命中不变）：
    // 用户导航位置不受影响，不闪回首条
    fileTree.value = JSON.parse(JSON.stringify(fileTree.value))
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
  })

  it('watch drops activePath when not searching', async () => {
    const { query, activePath } = createComposable()
    query.value = 'use'
    await nextTick()
    expect(activePath.value).not.toBeNull()
    query.value = ''
    await nextTick()
    expect(activePath.value).toBeNull()
  })

  it('watch drops activePath when query is only whitespace', async () => {
    const { query, activePath } = createComposable()
    query.value = 'use'
    await nextTick()
    query.value = '   '
    await nextTick()
    expect(activePath.value).toBeNull()
  })

  it('watch reacts to fileTree changes as well', async () => {
    const { query, activePath } = createComposable()
    query.value = 'new'
    await nextTick()
    expect(activePath.value).toBeNull()

    fileTree.value = [...fileTree.value, makeFile('newStuff.ts', '/newStuff.ts')]
    await nextTick()
    expect(activePath.value).toBe('/newStuff.ts')
  })

  // ── activePath ────────────────────────────────────────────

  it('activePath returns null when not searching', () => {
    const { activePath } = createComposable()
    expect(activePath.value).toBeNull()
  })

  it('activePath returns path of active match when searching', async () => {
    const { query, activePath } = createComposable()
    query.value = 'use'
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useAuth.ts')
  })

  // clear/selectActive 为内部实现（Escape/Enter 分支调用），行为经下方 handleKeydown 用例覆盖

  // ── handleKeydown IME 组合守卫 ─────────────────────────────

  it('handleKeydown ignores Enter during IME composition (isComposing)', () => {
    const { query, handleKeydown } = createComposable()
    query.value = 'Button'
    const event = keyEvent('Enter', { isComposing: true })
    handleKeydown(event as KeyboardEvent)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('handleKeydown ignores Escape when keyCode is 229', () => {
    const { query, handleKeydown } = createComposable()
    query.value = 'searching'
    const event = keyEvent('Escape', { keyCode: 229 })
    handleKeydown(event as KeyboardEvent)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(query.value).toBe('searching')
  })

  // ── handleKeydown Escape ──────────────────────────────────

  it('handleKeydown Escape calls clear and prevents default', () => {
    const { query, handleKeydown } = createComposable()
    query.value = 'searching'
    const event = keyEvent('Escape')
    handleKeydown(event as KeyboardEvent)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(query.value).toBe('')
  })

  // ── handleKeydown ArrowDown ───────────────────────────────

  it('handleKeydown ArrowDown cycles activeIndex forward', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useAuth.ts')

    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
  })

  it('handleKeydown ArrowDown wraps to start', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    // advance to end
    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
    // should wrap to 0
    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useAuth.ts')
  })

  it('handleKeydown ArrowDown is no-op when no matches', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'nonexistent'
    await nextTick()
    handleKeydown(keyEvent('ArrowDown') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBeNull()
  })

  it('handleKeydown ArrowDown prevents default', async () => {
    const { query, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    const event = keyEvent('ArrowDown')
    handleKeydown(event as KeyboardEvent)
    // 有匹配项时阻止默认滚动行为（源码对方向键无条件 preventDefault，此处钉住有匹配的主路径）
    expect(event.preventDefault).toHaveBeenCalled()
  })

  // ── handleKeydown ArrowUp ─────────────────────────────────

  it('handleKeydown ArrowUp cycles activeIndex backward', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    // activeIndex starts at 0, ArrowUp wraps to last
    handleKeydown(keyEvent('ArrowUp') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
  })

  it('handleKeydown ArrowUp wraps from start to end', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    handleKeydown(keyEvent('ArrowUp') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useSearch.ts')
    // ArrowUp again → index 0
    handleKeydown(keyEvent('ArrowUp') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBe('/src/composables/useAuth.ts')
  })

  it('handleKeydown ArrowUp is no-op when no matches', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'nonexistent'
    await nextTick()
    handleKeydown(keyEvent('ArrowUp') as KeyboardEvent)
    await nextTick()
    expect(activePath.value).toBeNull()
  })

  it('handleKeydown ArrowUp prevents default', async () => {
    const { query, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    const event = keyEvent('ArrowUp')
    handleKeydown(event as KeyboardEvent)
    // 有匹配项时阻止默认滚动行为（源码对方向键无条件 preventDefault，此处钉住有匹配的主路径）
    expect(event.preventDefault).toHaveBeenCalled()
  })

  // ── handleKeydown Enter ───────────────────────────────────

  it('handleKeydown Enter selects active match', async () => {
    const { query, handleKeydown } = createComposable()
    query.value = 'Button'
    await nextTick()
    handleKeydown(keyEvent('Enter') as KeyboardEvent)
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Button.vue' })
    )
  })

  it('handleKeydown Enter prevents default', () => {
    const { handleKeydown } = createComposable()
    const event = keyEvent('Enter')
    handleKeydown(event as KeyboardEvent)
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it('handleKeydown Enter is no-op when no matches (selectActive guards)', async () => {
    const { query, handleKeydown } = createComposable()
    query.value = 'nonexistent'
    await nextTick()
    handleKeydown(keyEvent('Enter') as KeyboardEvent)
    expect(onSelect).not.toHaveBeenCalled()
  })

  // ── handleKeydown other keys ──────────────────────────────

  it('handleKeydown other key is no-op', async () => {
    const { query, activePath, handleKeydown } = createComposable()
    query.value = 'use'
    await nextTick()
    const before = activePath.value
    const event = keyEvent('a')
    handleKeydown(event as KeyboardEvent)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(activePath.value).toBe(before)
    expect(onSelect).not.toHaveBeenCalled()
    expect(query.value).toBe('use')
  })

  // ── Edge: query with leading/trailing whitespace ──────────

  it('displayTree trims query whitespace', () => {
    const { query, displayTree } = createComposable()
    query.value = '  button  '
    expect(displayTree.value).toHaveLength(1)
    expect(displayTree.value[0].children![0].children![0].name).toBe('Button.vue')
  })

  it('displayTree trims leading whitespace and filters', () => {
    const { query, displayTree } = createComposable()
    query.value = '  but'
    expect(displayTree.value).toHaveLength(1)
    expect(displayTree.value[0].children![0].children![0].name).toBe('Button.vue')
  })

  // ── Edge: no children in tree ─────────────────────────────

  it('displayTree handles empty fileTree', () => {
    const localTree = ref<FileTreeNodeData[]>([])
    const { query, displayTree } = useTreeSearch(localTree, onSelect)
    expect(displayTree.value).toEqual([])
    query.value = 'test'
    expect(displayTree.value).toEqual([])
  })

  it('displayTree handles flat file-only tree', () => {
    const localTree = ref<FileTreeNodeData[]>([
      makeFile('a.txt', '/a.txt'),
      makeFile('b.txt', '/b.txt'),
    ])
    const { query, displayTree } = useTreeSearch(localTree, onSelect)
    query.value = 'a'
    expect(displayTree.value).toEqual([makeFile('a.txt', '/a.txt')])
  })

  // ── Edge: directory with no children but name matches ─────

  it('displayTree includes empty directory when its name matches', () => {
    const localTree = ref<FileTreeNodeData[]>([
      makeDir('emptyDir', '/emptyDir', [], false),
      makeFile('other.txt', '/other.txt'),
    ])
    const { query, displayTree } = useTreeSearch(localTree, onSelect)
    query.value = 'empty'
    const result = displayTree.value
    expect(result).toHaveLength(1)
    expect(result[0].name).toBe('emptyDir')
    expect(result[0].expanded).toBe(true)
    expect(result[0].children).toEqual([])
  })
})