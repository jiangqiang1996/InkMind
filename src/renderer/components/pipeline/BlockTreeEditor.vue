<script setup lang="ts">
// 区块树编辑器（声明层的唯一编辑面）
//
// 递归渲染：容器区块（循环 / 分组）把 children 交给自身再渲染（嵌套实例的工具栏把新增
// 追加到该容器的子级），叶子区块（任务）只出字段卡。
// 全部形态操作（增删改移、启停、字段 patch）走 utils/block-tree-editor 的不可变纯函数，
// 组件只取事件字段并落地——形态规则与 DOM 逻辑各归一处。

import { NAlert, NButton, NIcon } from 'naive-ui'
import { Plus } from '@vicons/tabler'
import { computed, nextTick, ref, watch } from 'vue'
import type { AgentMeta } from '@shared/types/agent'
import type { PipelineBlock } from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import BlockNodeCard from './BlockNodeCard.vue'
import {
  moveBlock,
  newGroupBlock,
  newLoopBlock,
  newTaskBlock,
  patchBlock,
  removeBlock,
  replaceChildrenOf,
  takenBlockIds,
  toggleBlockEnabled,
} from '../../utils/block-tree-editor'

const props = defineProps<{
  blocks: PipelineBlock[]
  agents: readonly AgentMeta[]
  agentsError: string | null
  /** 缺省用 writer 作新任务块的初始代理（写作是最常用形态，少一次下拉操作） */
  defaultAgentId: string
  /** 整棵树的区块 id 占用表（根实例缺省现算，嵌套实例由根透传）：新建 id 必须全树唯一 */
  takenIds?: ReadonlySet<string>
  /** 根级允许删成空树；嵌套容器子级必须非空。 */
  allowEmpty?: boolean
}>()

const emit = defineEmits<{ change: [blocks: PipelineBlock[]] }>()

const ui = C().pipeline.ui
/** 本实例刚生成、但父级草稿尚未回流的区块 id：连续快速点击新增时 props.blocks 还是旧值，
 *  只用它算占用表会生成重复 id（落盘校验拒绝整次自动保存）。props.blocks 一更新即清空。 */
const pendingIds = ref<string[]>([])
watch(() => props.blocks, () => { pendingIds.value = [] })
/** 新建区块的 id 占用表：根实例按整棵当前树现算，嵌套实例必须用根透传的同一份全树集合 */
const treeTakenIds = computed(() => {
  const taken = new Set(props.takenIds ?? takenBlockIds(props.blocks))
  for (const id of pendingIds.value) taken.add(id)
  return taken
})
function rememberPending(...ids: string[]): void {
  pendingIds.value = [...pendingIds.value, ...ids]
}

/** 本实例的区块列表（滚动定位用；容器级滚动由祖先承担） */
const listRef = ref<HTMLElement | null>(null)

function apply(next: PipelineBlock[]): void {
  emit('change', next)
}

/**
 * 新增区块后把新卡片滚进视野：点击必须看得见反馈。
 * 树长时新块追加在末尾且落在滚动区之外，不滚动就呈现为「点了没反应」。
 * 只在新增后调用——字段编辑（每次击键）都滚动会把正在输入的字段顶走。
 */
async function revealLastCard(): Promise<void> {
  await nextTick()
  const list = listRef.value
  if (!list) return
  const items = list.querySelectorAll('.block-tree-item')
  const last = items[items.length - 1]
  const card = last?.querySelector('.block-card')
  card?.scrollIntoView({ block: 'nearest' })
}

function addTask(): void {
  const task = newTaskBlock(treeTakenIds.value, props.defaultAgentId)
  rememberPending(task.id)
  apply([...props.blocks, task])
  void revealLastCard()
}

function addLoop(): void {
  // 循环出厂即带一个任务块：空循环在编译期恒为空集，建出来就跑不出东西
  const task = newTaskBlock(treeTakenIds.value, props.defaultAgentId)
  const loop = newLoopBlock(treeTakenIds.value, task)
  rememberPending(task.id, loop.id)
  apply([...props.blocks, loop])
  void revealLastCard()
}

function addGroup(): void {
  const task = newTaskBlock(treeTakenIds.value, props.defaultAgentId)
  const group = newGroupBlock(treeTakenIds.value, task)
  rememberPending(task.id, group.id)
  apply([...props.blocks, group])
  void revealLastCard()
}
</script>

<template>
  <div class="block-tree">
    <n-alert v-if="props.agentsError" type="error" size="small" :title="props.agentsError" class="block-tree-alert" />

    <div class="block-tree-toolbar">
      <span class="block-tree-title">{{ ui.blocksTitle }}</span>
      <n-button size="tiny" quaternary type="primary" @click="addTask">
        <template #icon><n-icon><Plus /></n-icon></template>{{ ui.addTask }}
      </n-button>
      <n-button size="tiny" quaternary type="primary" @click="addLoop">
        <template #icon><n-icon><Plus /></n-icon></template>{{ ui.addLoop }}
      </n-button>
      <n-button size="tiny" quaternary type="primary" @click="addGroup">
        <template #icon><n-icon><Plus /></n-icon></template>{{ ui.addGroup }}
      </n-button>
    </div>

    <!-- 空态引导：三枚新增按钮就在上方，这里只说明三种区块的关系 -->
    <p v-if="!props.blocks.length" class="block-tree-empty">{{ ui.emptyBlocks }}</p>

    <ul class="block-tree-list" ref="listRef">
      <li v-for="(block, index) in props.blocks" :key="block.id" class="block-tree-item">
        <BlockNodeCard
          :block="block"
          :index="index"
          :sibling-count="props.blocks.length"
          :can-remove="props.blocks.length > 1 || props.allowEmpty !== false"
          :agents="props.agents"
          :agents-error="props.agentsError"
          @patch="(id, patch) => apply(patchBlock(props.blocks, id, patch))"
          @remove="id => apply(removeBlock(props.blocks, id))"
          @move="(id, offset) => apply(moveBlock(props.blocks, id, offset))"
          @toggle="(id, enabled) => apply(toggleBlockEnabled(props.blocks, id, enabled))"
        />

        <!-- 容器子级：递归自身；深度超限由校验与编译期以同一上限硬拒绝 -->
        <div v-if="block.kind !== 'task'" class="block-tree-children">
          <BlockTreeEditor
            :blocks="block.children"
            :agents="props.agents"
            :agents-error="props.agentsError"
            :default-agent-id="props.defaultAgentId"
            :taken-ids="treeTakenIds"
            :allow-empty="false"
            @change="next => apply(replaceChildrenOf(props.blocks, block.id, next))"
          />
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.block-tree { display: grid; gap: var(--ink-sp-2); min-width: 0; }
.block-tree-alert { margin: 0; }
.block-tree-toolbar { display: flex; align-items: center; gap: var(--ink-sp-2); }
.block-tree-title { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 700; }
.block-tree-empty { margin: 0; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); line-height: 1.5; }
.block-tree-list { display: grid; gap: var(--ink-sp-2); margin: 0; padding: 0; list-style: none; }
.block-tree-item { display: grid; gap: var(--ink-sp-2); min-width: 0; }
.block-tree-children {
  display: grid;
  gap: var(--ink-sp-2);
  padding-left: var(--ink-sp-4);
  border-left: 2px solid var(--ink-line);
}
</style>
