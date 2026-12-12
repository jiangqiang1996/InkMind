import { computed, ref, watch, type Ref } from 'vue'
import type { FileTreeNodeData } from '@shared/types'
import { isImeComposing } from '../utils/ime'

/**
 * 项目浏览器文件树的纯过滤 + 键盘导航。
 * 输入框 DOM 由消费者（EditorLayout 搜索框）自行持有，本 composable 只暴露状态与事件处理。
 */
export function useTreeSearch(
  fileTree: Ref<FileTreeNodeData[]>,
  onSelect: (node: FileTreeNodeData) => void
) {
  const query = ref('')
  const matches = ref<FileTreeNodeData[]>([])
  const activeIndex = ref(0)
  const searching = computed(() => query.value.trim().length > 0)
  const activePath = computed(() => {
    if (!searching.value) return null
    return matches.value[activeIndex.value]?.path ?? null
  })

  /** 查询归一化：displayTree 过滤与 matches 收集共用，保证两处口径一致。
   *  toLowerCase（区域无关）与 FileTreeNode.vue 高亮切分 nameParts 同口径——
   *  toLocaleLowerCase 在土耳其语等区域下 i/İ 折叠不同，会出现命中但高亮错位 */
  function normalizeQuery(raw: string): string {
    return raw.trim().toLowerCase()
  }

  function nodeNameMatches(node: FileTreeNodeData, normalizedQuery: string): boolean {
    return node.name.toLowerCase().includes(normalizedQuery)
  }

  /** 深度优先收集所有名称命中的节点（键盘导航候选列表）；同时把命中目录的展开态写回原树节点：
   *  展开回写此前藏在 displayTree computed 内（副作用），现收敛到本函数——由 watch 同步触发
   *  （flush: 'sync'，保证先于 displayTree 读取落地），computed 保持纯推导。
   *  命中路径默认展开，清空查询后保持展开，对齐 IDEA 搜索行为与 revealPathInTree 口径——
   *  用户顺着搜索结果进入目录后清除查询，若展开态随副本一起消失会「弹回」折叠树，丢失浏览上下文。
   *  用户在搜索态显式 toggle 的目录以原树节点为准（过滤视图副本的 expanded 直连原树，见 displayTree）。
   *  返回值为子树（含自身）是否命中，供父目录判定是否展开。
   *  副作用契约（消费方须知）：本函数会就地修改入参 nodes 中命中目录节点的 expanded 属性
   *  （写回原树是上述「命中路径默认展开」设计的组成部分）；传入 Pinia 深度响应式树时该变异
   *  会触发依赖 expanded 的重算——新消费方不得假设入参不可变 */
  function collectMatches(nodes: FileTreeNodeData[], normalizedQuery: string, out: FileTreeNodeData[]): boolean {
    let subtreeMatched = false
    for (const node of nodes) {
      const selfMatch = nodeNameMatches(node, normalizedQuery)
      if (selfMatch) out.push(node)
      const childMatch = node.children ? collectMatches(node.children, normalizedQuery, out) : false
      if (node.type === 'directory' && (selfMatch || childMatch) && !node.expanded) node.expanded = true
      if (selfMatch || childMatch) subtreeMatched = true
    }
    return subtreeMatched
  }

  const displayTree = computed(() => {
    if (!searching.value) return fileTree.value
    const normalizedQuery = normalizeQuery(query.value)

    const filterNodes = (nodes: FileTreeNodeData[]): FileTreeNodeData[] => {
      const result: FileTreeNodeData[] = []
      for (const node of nodes) {
        const nameMatches = nodeNameMatches(node, normalizedQuery)
        const children = node.children ? filterNodes(node.children) : []
        if (!nameMatches && children.length === 0) continue
        if (node.type === 'directory') {
          // 目录副本只替换 children（过滤后的子树），expanded 读写直连原树节点——展开态单一真源。
          // 命中路径的默认展开由 collectMatches 同步写回原树（watch flush: 'sync'，computed 保持纯推导）；
          // 消费方（行点击/方向键/搜索框 Enter）对过滤视图目录的 toggle 落到原树节点后副本随之重渲染，
          // 既有视觉反馈又不丢原树状态——不再出现「副本恒展开、原树被静默翻成折叠」的双份展开态
          result.push({
            ...node,
            children,
            get expanded(): boolean {
              return node.expanded === true
            },
            set expanded(value: boolean) {
              node.expanded = value
            },
          })
        } else {
          result.push(node)
        }
      }
      return result
    }

    return filterNodes(fileTree.value)
  })

  // fileTree 由 editor store 以整树替换方式更新（mergeExpandedState 产出新数组），
  // 引用变更即可触发；就地变更（expanded/status）不影响名称匹配，无需 deep 全树重扫。
  // 触发源区分：query 变化时候选列表整体换代，旧索引指向的条目可能已不存在或语义无关
  // （如 'a' 命中 10 项导航到第 8 项后键入 'ab' 剩 9 项，索引 7 高亮跳到无关尾部条目），
  // 必须归零；仅 fileTree 后台刷新时保留当前导航位置，只做上界钳制
  // flush: 'sync'：命中路径的展开回写必须先于任何 displayTree 读取落地，否则过滤视图会先按
  // 「未展开」渲染一帧（副本 expanded 直连原树，见上）
  watch([fileTree, query], ([, nextQuery], oldSources) => {
    if (!searching.value) {
      matches.value = []
      activeIndex.value = 0
      return
    }

    const nextMatches: FileTreeNodeData[] = []
    collectMatches(fileTree.value, normalizeQuery(query.value), nextMatches)
    matches.value = nextMatches
    const queryChanged = nextQuery !== oldSources[1]
    if (queryChanged || activeIndex.value >= nextMatches.length) activeIndex.value = 0
  }, { flush: 'sync' })

  function clear() {
    query.value = ''
  }

  function selectActive() {
    const match = matches.value[activeIndex.value]
    if (!match) return
    onSelect(match)
  }

  function handleKeydown(event: KeyboardEvent) {
    // 中文 IME 组合输入期间不响应导航键（Enter/Esc/方向键属组合流程）；
    // 判定单一来源 isImeComposing（utils/ime），keyCode 229 兜底已内含
    if (isImeComposing(event)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      clear()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (matches.value.length) activeIndex.value = (activeIndex.value + 1) % matches.value.length
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (matches.value.length) activeIndex.value = (activeIndex.value - 1 + matches.value.length) % matches.value.length
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      selectActive()
    }
  }

  // 仅暴露消费者（EditorLayout）实际使用的接口：matches/searching/selectActive
  // 均为内部实现细节，不再导出；clear 供「在文件树中定位」清掉过滤使目标回到 DOM
  return {
    query,
    activePath,
    displayTree,
    handleKeydown,
    clear,
  }
}
