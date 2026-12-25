<template>
  <main
    class="workspace-shell"
    :data-theme="theme"
    :style="shellStyle"
    :aria-label="`作品工作空间 - ${novelDisplayName}`"
  >
    <!-- Top Toolbar -->
    <header class="workspace-topbar">
      <div class="topbar-left">
        <button class="topbar-btn" title="返回列表" aria-label="返回列表" @click="showNovelList">
          <n-icon size="18"><ArrowLeft /></n-icon>
        </button>
        <button class="topbar-btn sidebar-toggle" :class="{ active: sidebarOpen }" :aria-pressed="sidebarOpen" :title="shortcut('文件浏览（Ctrl+Shift+B）')" aria-label="文件浏览" @click="sidebarOpen = !sidebarOpen">
          <n-icon size="18"><Files /></n-icon>
        </button>
        <div class="topbar-breadcrumb">
          <!-- 书名内联编辑（书号解耦：目录 ID 终身不变，展示名随时可改）：
               点击进入输入态，Enter/blur 提交，Esc 取消 -->
          <input
            v-if="editingName"
            :ref="setNameInputRef"
            v-model="nameDraft"
            class="breadcrumb-novel breadcrumb-novel-edit"
            data-testid="breadcrumb-name-input"
            :maxlength="NOVEL_NAME_MAX_LENGTH"
            :aria-label="`重命名作品（当前：${novelDisplayName}）`"
            @keydown.enter="handleNovelNameEnter"
            @keydown.esc="handleNovelNameEscape"
            @blur="commitNameEdit"
          />
          <span
            v-else
            class="breadcrumb-novel breadcrumb-novel-clickable"
            data-testid="breadcrumb-novel-name"
            role="button"
            tabindex="0"
            title="点击重命名书籍"
            @click="startNameEdit"
            @keydown.enter.prevent="startNameEdit"
            @keydown.space.prevent="startNameEdit"
          >{{ novelDisplayName }}</span>
          <span v-if="activeTab" class="breadcrumb-sep">/</span>
          <span v-if="activeTab" class="breadcrumb-file">{{ activeTab.name }}</span>
        </div>
      </div>

      <div class="topbar-center">
        <button type="button" class="topbar-search" @click="openPalette('files')">
          <n-icon size="16"><Search /></n-icon>
          <span class="search-placeholder">搜索文件或命令...</span>
          <kbd>{{ shortcut('Ctrl+P') }}</kbd>
        </button>
        <button type="button" class="topbar-ask" title="向 AI 助手描述你想做的事（规划、续写、改稿、设置）" @click="openAssistantComposer">
          <n-icon size="15"><Wand /></n-icon>
          <span>问 AI</span>
        </button>
      </div>

      <div class="topbar-right">
        <!-- 两个 AI 会话入口相邻聚合：写作助手（浮窗，绑定当前文件）与 AI 助手（右栏全局会话），
             以分隔线与窗口级操作（工作流/主题/设置）分组 -->
        <button
          class="topbar-btn"
          :class="{ active: floating.open, running: !floating.open && floating.hasActiveTask }"
          :aria-pressed="floating.open"
          :title="!floating.open && floating.hasActiveTask ? '写作助手任务运行中，点击查看或中止' : floatingVisible ? '写作助手（绑定当前文件）' : floatingSuppressedReason ? `写作助手（绑定当前文件）——${floatingSuppressedReason}` : '写作助手（绑定当前文件）'"
          :aria-label="!floating.open && floating.hasActiveTask ? '写作助手任务运行中，点击查看或中止' : '写作助手（绑定当前文件）'"
          data-testid="floating-assistant-btn"
          @click="handleFloatingToggle()"
        >
          <n-icon size="18"><Wand /></n-icon>
        </button>
        <button
          class="topbar-btn"
          :class="{ active: panelOpen, running: !panelOpen && hiddenAttentionCount > 0 }"
          :aria-pressed="panelOpen"
          :title="!panelOpen && hiddenAttentionCount > 0 ? `AI 助手（${hiddenAttentionCount} 项等待处理）` : shortcut('AI 助手（Ctrl+J）')"
          :aria-label="!panelOpen && hiddenAttentionCount > 0 ? 'AI 助手（有等待处理的事项）' : 'AI 助手'"
          data-testid="ai-assistant-btn"
          @click="panelOpen = !panelOpen"
        >
          <n-icon size="18"><MessageCircle /></n-icon>
          <span v-if="!panelOpen && hiddenAttentionCount > 0" class="badge">{{ hiddenAttentionCount }}</span>
        </button>
        <div class="topbar-separator" aria-hidden="true" />
        <button class="topbar-btn" :class="{ active: workflow.panelOpen, running: workflow.hasActiveRun && !workflow.panelOpen }" :aria-pressed="workflow.panelOpen" :title="workflowTopbarTitle" aria-label="工作流" @click="workflow.togglePanel">
          <n-icon size="18"><Playlist /></n-icon>
          <span v-if="workflow.hasActiveRun && !workflow.panelOpen" class="badge">{{ workflow.runProgress.done }}/{{ workflow.runProgress.total }}</span>
        </button>
        <!-- 截图贴图（全局快捷键之外的鼠标入口；与列表/设置窗共用同一组件） -->
        <SnipCaptureButton />
        <!-- 明暗切换（配色风格在设置窗「主题」面板选择）：跨窗口同步由 useTheme 广播承担；
             Ctrl+Shift+T 快捷键与命令面板的「切换主题」同走 toggleTheme（亮暗快速切换） -->
        <ThemeModeToggle />
        <button class="topbar-btn" title="项目写作参数" aria-label="项目写作参数" data-testid="project-writing-params-btn" @click="projectWritingParamsVisible = true">
          <n-icon size="18"><Feather /></n-icon>
        </button>
        <button class="topbar-btn" title="设置" aria-label="设置" @click="openSettings">
          <n-icon size="18"><Settings /></n-icon>
        </button>
      </div>
    </header>

    <!-- Main Area -->
    <!-- 抽屉态惰性化整个工作区，但审批卡/问答卡是阻塞型交互（模型正等用户裁决），在途时保持工作区可交互 -->
    <div class="workspace-body" :inert="(workflow.panelOpen && !hasBlockingCards) || undefined">
      <!-- Left Sidebar -->
      <!-- 左栏收起后的图标轨：贴左缘常驻 48px，点击展开（可点、可聚焦、带 title 提示） -->
      <button v-if="!sidebarOpen" type="button" class="collapsed-rail collapsed-rail--left" title="展开侧栏" aria-label="展开侧栏" @click="sidebarOpen = true">
        <n-icon :size="18"><ChevronsRight /></n-icon>
        <n-icon :size="16"><Files /></n-icon>
      </button>
      <aside class="workspace-sidebar" :class="{ open: sidebarOpen, 'is-resizing': draggingLeft }" :inert="sidebarOpen ? undefined : true" :style="[{ width: sidebarOpen ? sidebarWidth + 'px' : undefined }, sidebarFontVars]">
        <div class="sidebar-search">
          <n-input
            v-model:value="treeSearchQuery"
            size="small"
            placeholder="过滤目录树"
            clearable
            @keydown="handleTreeSearchKeydown"
          >
            <template #prefix><n-icon :component="Search" /></template>
          </n-input>
          <button type="button" class="panel-btn" title="折叠侧栏" aria-label="折叠侧栏" @click="sidebarOpen = false">
            <n-icon size="16"><ChevronsLeft /></n-icon>
          </button>
        </div>

        <!-- Section Quick Nav -->
        <nav class="sidebar-sections">
          <button
            v-for="section in navSections"
            :key="section.path"
            class="section-btn"
            :class="{ active: isSectionActive(section.path) }"
            @click="revealSection(section.path)"
          >
            <n-icon :size="14" :component="section.icon" />
            <span>{{ section.label }}</span>
          </button>
        </nav>

        <div class="sidebar-divider" />

        <!-- File Tree -->
        <div
          class="sidebar-tree"
          :class="{ 'is-root-drag-over': treeRootDragOver }"
          role="tree"
          aria-label="作品文件树"
          @contextmenu.prevent="handleRootContextMenu"
          @dragover="handleTreeRootDragOver"
          @dragleave="handleTreeRootDragLeave"
          @drop="handleTreeRootDrop"
        >
          <div v-if="editor.fileTreeStatus === 'loading'" class="tree-loading">
            <n-spin size="small" />
          </div>
          <div v-else-if="editor.fileTreeStatus === 'error'" class="tree-error">
            <p>{{ editor.fileTreeError }}</p>
            <n-button size="tiny" @click="refreshTreeExplicit">重试</n-button>
          </div>
          <div v-else-if="filteredTree.length === 0 && treeSearchQuery.trim()" class="tree-loading">
            <!-- 搜索零命中空态：与「树未加载」区分，文案同加载/失败占位口径 -->
            <p>无匹配结果</p>
          </div>
          <div v-else-if="filteredTree.length === 0" class="tree-loading">
            <p>暂无文件，右键目录新建</p>
          </div>
          <div v-else class="tree-content">
            <FileTreeNode
              v-for="node in filteredTree"
              :key="node.path"
              :node="node"
              :level="0"
              :selected-path="editor.selectedPath"
              :search-query="treeSearchQuery"
              :search-active-path="treeSearchActivePath"
              :cut-path="clipboardCutPath"
              @selectFile="handleTreeNodeSelect"
              @toggleDir="toggleNode"
              @contextmenu="handleTreeContextMenu"
              @moveNode="handleFileMove"
              @aiAssist="handleTreeNodeAiAssist"
              @importExternalFiles="handleImportExternalFiles"
            />
          </div>
        </div>

        <!-- Sidebar Footer -->
        <div class="sidebar-footer">
          <span class="footer-stat" :title="bodyWordsTitle">{{ isScreenplayProject ? '剧本' : '正文' }} {{ totalBodyWords.toLocaleString() }} 字</span>
          <button class="footer-btn" title="刷新" aria-label="刷新文件树" :disabled="treeRefreshing" @click="refreshTreeFromFooter">
            <n-icon size="14" :class="{ spinning: treeRefreshing }"><Refresh /></n-icon>
          </button>
        </div>
      </aside>

      <!-- Sidebar Resize Handle：与右栏手柄同一组件（components/chat/PanelResizeHandle），仅锚缘相反 -->
      <PanelResizeHandle
        v-if="sidebarOpen"
        :width="sidebarWidth"
        :min-width="sidebarMinWidth()"
        :max-width="maxWidthFor('sidebar')"
        :dragging="draggingLeft"
        :label="sidebarHandleLabel"
        testid="sidebar-resize-handle"
        @drag="sidebarController.startDrag"
        @key="sidebarController.handleResizeKey"
      />

      <!-- Center Editor -->
      <section class="workspace-center">
        <AiTaskBar v-if="taskBarLabel" :label="taskBarLabel" :progress-text="aiProgressText" @abort="handleTaskBarAbort" />
        <!-- 图片预览标签：与 EditorCanvas 互斥渲染（对齐 diff 标签让位插槽的口径）。
             保留标签栏（FileTabs）以维持标签切换，编辑面换为只读 ImagePreview（无 CodeMirror、无缓冲） -->
        <section v-if="activeTab?.kind === 'image'" class="image-canvas" role="tabpanel" :aria-label="activeTab.name">
          <FileTabs
            :tabs="editor.tabs"
            :active-id="editor.activeTabId || ''"
            @select="selectTab"
            @close="closeTab"
            @close-others="closeOthers"
            @close-left="closeLeftTabs"
            @close-right="closeRightTabs"
            @close-all="closeAllTabs"
            @reorder="handleTabReorder"
            @pin="handleTabPin"
            @copy-path="handleTabCopyPath"
            @reveal-in-tree="handleTabRevealInTree"
          />
          <ImagePreview :key="`${activeTab.path}:${imageRevisions[activeTab.path] ?? 0}`" :path="activeTab.path" :name="activeTab.name" />
        </section>
        <!-- 大纲图格式（.mind 思维导图 / .tl 时间轴）独立编辑面：与 EditorCanvas 互斥；
             画布与 JSON 源码两个模式由编辑器自身承载（源码即磁盘实际存储格式） -->
        <section
          v-else-if="activeGraphKind && activeTab"
          class="outline-canvas-wrap"
          role="tabpanel"
          :aria-label="activeTab.name"
        >
          <FileTabs
            :tabs="editor.tabs"
            :active-id="editor.activeTabId || ''"
            @select="selectTab"
            @close="closeTab"
            @close-others="closeOthers"
            @close-left="closeLeftTabs"
            @close-right="closeRightTabs"
            @close-all="closeAllTabs"
            @reorder="handleTabReorder"
            @pin="handleTabPin"
            @copy-path="handleTabCopyPath"
            @reveal-in-tree="handleTabRevealInTree"
          />
          <MindmapEditor v-if="activeGraphKind === 'mind'" ref="visualEditor" :key="activeTab.id" :path="activeTab.path" @ask-ai="handleOutlineAskAi" />
          <TimelineEditor v-else-if="activeGraphKind === 'timeline'" ref="visualEditor" :key="activeTab.id" :path="activeTab.path" :chapters="outlineChapterIndex" @ask-ai="handleOutlineAskAi" @open-chapter="handleOpenChapter" />
          <CharacterGraphEditor v-else ref="visualEditor" :key="activeTab.id" :path="activeTab.path" :chapters="outlineChapterIndex" @ask-ai="handleOutlineAskAi" @open-file="handleOpenChapter" />
        </section>
        <!-- 文件标签渲染段：续接上方视觉标签段的 v-else 链——横幅与编辑区同处一个
             template 槽（横幅 v-if 独立于链），避免横幅 v-if 截断链导致视觉标签双渲染 -->
        <template v-else>
        <!-- §一-34：磁盘分叉常驻横幅（外部更新而本视图有未保存修改） -->
        <div v-if="activeTabHasDiskDivergence" class="disk-divergence-banner">
          <div class="disk-divergence-content">
            <AlertTriangle class="disk-divergence-icon" />
            <span class="disk-divergence-text">磁盘内容已被外部更新，编辑器保留你的未保存版本</span>
          </div>
          <div class="disk-divergence-actions">
            <n-button size="small" @click="reloadDiskVersion">重新加载磁盘版本</n-button>
            <n-button size="small" type="primary" @click="keepMyVersion">保留我的版本</n-button>
          </div>
        </div>
        <div class="editor-script-shell" :class="{ 'has-script-panel': activeScriptTab }">
        <EditorCanvas
          ref="editorCanvasRef"
          :active-tab="activeTab"
          :tabs="editor.tabs"
          :active-tab-id="editor.activeTabId"
          :content="activeContent"
          :save-state="activeState?.saveState || 'clean'"
          :view-mode="markdownViewMode"
          :word-count="wordCount"
          :line-count="lineCount"
          :is-locked="activeFileLocked"
          :editor-font-size="editorFontSize"
          :suppress-selection-bar="floatingVisible"
          :structure-mode="structureMode"
          :script-mode="scriptEditorMode"
          @change="handleEditorChange"
          @update:script-mode="setScriptEditorMode"
          @selection-change="selection = $event"
          @select-tab="selectTab"
          @close-tab="closeTab"
          @close-others="closeOthers"
          @close-left="closeLeftTabs"
          @close-right="closeRightTabs"
          @close-all="closeAllTabs"
          @save="saveActive"
          @update:view-mode="markdownViewMode = $event"
          @assist-custom="handleCustomAssist"
          @open-explorer="sidebarOpen = true"
          @ask-assistant="openAssistantComposer"
          @reorder="handleTabReorder"
          @pin="handleTabPin"
          @copy-path="handleTabCopyPath"
          @reveal-in-tree="handleTabRevealInTree"
          @find="handleEditorFind"
          @article-rewrite="handleArticleRewrite"
        >
          <template #diff-surface>
            <div v-if="activeDiffVersionId" class="version-diff-surface">
              <div class="version-preview-switch">
                <span class="version-path" :title="versionPreview?.filePath ?? ''">{{ versionPreview?.filePath ?? '读取版本中…' }}</span>
                <n-tooltip trigger="hover" placement="bottom">
                  <template #trigger>
                    <span class="version-switch-trigger">
                      <n-button size="small" :type="showRestorePreview ? 'default' : 'primary'" :disabled="!versionPreview" @click="showRestorePreview = false">版本改动</n-button>
                    </span>
                  </template>
                  该版本节点的写入改动：对比该次写入前与写入后的内容（只读留档）
                </n-tooltip>
                <n-tooltip trigger="hover" placement="bottom">
                  <template #trigger>
                    <span class="version-switch-trigger">
                      <n-button size="small" :type="showRestorePreview ? 'primary' : 'default'" :disabled="!versionPreview" @click="showRestorePreview = true">恢复预览</n-button>
                    </span>
                  </template>
                  恢复目标可实时编辑：左栏当前磁盘内容，右栏保存后将写入磁盘的内容
                </n-tooltip>
                <n-tooltip trigger="hover" placement="bottom">
                  <template #trigger>
                    <span class="version-switch-trigger">
                      <n-button size="small" type="primary" :loading="versionBusy" :disabled="!versionPreview || !versionDraft.trim() || versionDraft === versionPreview.currentContent" @click="saveVersionDraft">保存</n-button>
                    </span>
                  </template>
                  将右栏恢复目标写入磁盘并记入版本历史；未保存的编辑只留在对比框内
                </n-tooltip>
                <n-tooltip trigger="hover" placement="bottom">
                  <template #trigger>
                    <span class="version-switch-trigger">
                      <n-button size="small" :disabled="!versionPreview || versionDraft === versionPreview.beforeContent" @click="resetVersionDraft">重置编辑</n-button>
                    </span>
                  </template>
                  丢弃右栏手动编辑，回到该次写入前的原始内容
                </n-tooltip>
                <n-tooltip trigger="hover" placement="bottom">
                  <template #trigger>
                    <span class="version-switch-trigger">
                      <n-button size="small" :disabled="versionBusy" @click="closeActiveDiffTab">关闭对比</n-button>
                    </span>
                  </template>
                  关闭当前版本对比标签并丢弃未保存的右栏编辑
                </n-tooltip>
              </div>
              <div v-if="!versionPreview && versionLoadError" class="tree-error version-diff-error">
                <p>{{ versionLoadError }}</p>
                <n-button size="small" @click="retryVersionDiff">重试</n-button>
              </div>
              <n-spin v-else-if="!versionPreview" class="version-diff-spin" />
              <IdeaDiffView
                v-else-if="showRestorePreview"
                :original="versionPreview.currentContent"
                :modified="versionDraft"
                original-label="当前磁盘内容"
                modified-label="恢复目标 · 保存后写入"
                :readonly="versionBusy"
                @update:modified="handleVersionDraftUpdate"
              />
              <IdeaDiffView
                v-else
                :original="versionPreview.beforeContent"
                :modified="versionPreview.afterContent"
                original-label="该次写入前"
                modified-label="该次写入后"
              />
            </div>
          </template>
          <template #structure-surface>
            <ScriptBlockEditor
              v-if="activeTab"
              ref="scriptBlockEditorRef"
              :content="activeContent"
              :path="activeTab.path"
              :locked="activeFileLocked"
              :save-state="activeState?.saveState || 'clean'"
              :writing-params-revision="writingParamsRevision"
              @change="handleEditorChange"
              @save="saveActive"
              @update:mode="setScriptEditorMode"
              @focus-scene="scriptStructureSceneIndex = $event"
            />
          </template>
          <template #surface-overlay>
            <!-- scrollToLine 契约为 1 基行号；大纲 heading.line 为 0 基（activeLine 高亮同口径），传参处 +1 换算 -->
            <DocumentOutline
              v-if="activeTab && outlineHeadings.length > 0"
              :headings="outlineHeadings"
              :active-line="activeOutlineLine"
              @scroll-to-line="(line) => editorCanvasRef?.scrollToLine(line + 1)"
            />
          </template>
        </EditorCanvas>
        <ScriptScenePanel
          v-if="activeScriptTab && activeTab"
          :content="activeContent"
          :path="activeTab.path"
          :active-line="activeScriptLine"
          :locked="activeFileLocked"
          :mode="scriptEditorMode"
          :active-scene-index="structureMode ? scriptStructureSceneIndex : null"
          :revision="versionRevision"
          :writing-params-revision="writingParamsRevision"
          :episodes="scriptEpisodes"
          :active-path="activeTab.path"
          @open-path="openScriptEpisode"
          @scroll-line="handleScriptScroll"
          @scroll-scene="handleScriptSceneFocus"
          @focus-line="handleScriptLineFocus"
          @insert="handleScriptInsert"
          @preview="scriptPreviewOpen = true"
          @export="handleScriptExport"
          @export-all="handleScriptExportAll"
          @update:mode="setScriptEditorMode"
        />
        </div>
        </template>

        <!-- IDEA Find in Files 弹出面板：非模态，悬浮于编辑区顶部。
             粘滞门 + 内部 v-if="visible" 双层：门未置位时组件不渲染，chunk 不被请求 -->
        <GlobalSearchPanel
          v-if="stickyMounted.globalSearch"
          ref="globalSearchPanelRef"
          :class="{ 'gsp-offset-taskbar': Boolean(taskBarLabel) }"
          @preview="handleSearchPreview"
          @jump="handleSearchJump"
          @closed="handleGlobalSearchClosed"
          @execute-replace="handleGlobalReplace"
        />

      </section>
      <!-- Panel Resize Handle：与左侧目录树手柄同一组件 -->
      <PanelResizeHandle
        v-if="panelOpen"
        :width="panelWidth"
        :min-width="panelMinWidth()"
        :max-width="maxWidthFor('panel')"
        :dragging="draggingRight"
        :label="panelHandleLabel"
        testid="panel-resize-handle"
        @drag="panelController.startDrag"
        @key="panelController.handleResizeKey"
      />

      <!-- Right Panel：外壳与列表窗全局助手同构（表头 + 交互坞 + 输入区三段，
           由 components/chat 下的共用组件装配） -->
      <aside
        class="workspace-panel"
        :class="{ open: panelOpen, 'is-resizing': draggingRight }"
        :inert="panelOpen ? undefined : true"
        :style="panelOpen ? panelStyle : undefined"
      >
        <ChatPanelHeader
          :title="panelTitle"
          :agents="chat.agents"
          :current-agent-id="chat.currentAgentId"
          :agent-disabled="chat.hasActiveChat"
          @collapse="panelOpen = false"
          @switch-agent="handleSwitchAgent"
        >
          <template #actions>
            <button class="panel-btn" title="历史会话" aria-label="历史会话" data-testid="chat-history-btn" @click="handleToggleHistory">
              <n-icon size="16"><History /></n-icon>
            </button>
            <button class="panel-btn" title="新建会话" aria-label="新建会话" :disabled="newSessionBusy" @click="handleNewSession">
              <n-icon size="16"><Plus /></n-icon>
            </button>
          </template>
        </ChatPanelHeader>

        <!-- 历史会话（与列表页全局助手同一实现 components/chat/SessionHistoryList）：
             列表态独占中段并隐藏交互坞与输入区；切回即接管实时视图可继续对话 -->
        <SessionHistoryList
          v-if="chat.historyOpen"
          class="panel-history"
          testid="chat-history"
          :entries="chat.historyEntries"
          :current-session-id="chat.sessionId"
          :error="chat.historyError"
          @close="chat.closeHistory()"
          @switch="handleSwitchHistory"
          @remove="chat.removeHistorySession"
          @clear-all="chat.clearHistoryAll()"
        />

        <template v-else>
        <!-- Chat Messages -->
        <ChatMessageList
          ref="chatListRef"
          :messages="chat.messages"
          :chat-state="chat.chatState"
          :active-task-id="chat.activeTaskId"
          :session-key="chat.sessionId"
          :suggestions="panelSuggestions"
          :fork-enabled="true"
          :actions-blocked="chat.actionBlocked"
          @retry="message => chat.retryMessage(message)"
          @regenerate-from="message => chat.requestUserAction('regenerate', message)"
          @rewind="message => chat.requestUserAction('rewind', message)"
          @branch="message => chat.requestUserAction('branch', message)"
          @edit-resend="(message, text) => chat.requestUserAction('edit', message, text)"
          @rollback="restoreVersion"
          @rollback-batch="rollbackFileChanges"
          @quick-send="handleQuickPrompt"
          :reply-handler="handleReplySubSession"
          @pending-action="(action, pendingId) => chat.updatePending(pendingId, action)"
        />

        </template>

        <!-- 输入区接管席位：有问答/审批卡时单卡接管输入区（官方 composer chain 语义），
             无待处理交互时渲染普通输入区；历史浏览态仍保留阻塞型卡片入口 -->
        <ChatActionDock :history-open="chat.historyOpen">
          <!-- Chat Input：上下文挂载 chip 行 + 会话模型 + 输入区 -->
          <ChatComposer
            :chat-state="chat.chatState"
            :current-agent="chat.currentAgent"
            :skills="chat.skillsForAgent"
            :usage="chat.displayedContextUsage"
            compressible
            @compress="handleCompressContext"
            :session-model-id="chat.sessionModelId"
            :thinking-level="chat.displayedThinkingLevel"
            :thinking-model="chat.sessionThinkingModel"
            :effective-model-ref="chat.effectiveModelRef"
            :model-options="chat.sessionModelOptions"
            :model-disabled="chat.hasActiveChat"
            :models-loading="chat.sessionModelsLoading"
            :scope-items="chat.fileScope"
            :pending-items="chat.pendingQueue"
            :pending-in-flight-ids="chat.pendingActionsInFlight"
            draft-key="novel-chat"
            @update:session-model="chat.setSessionModelId"
            @update:thinking-level="chat.setSessionThinkingLevel"
            @remove-scope="handleRemoveScope"
            @promote-pending="id => chat.updatePending(id, 'promote')"
            @cancel-pending="id => chat.updatePending(id, 'cancel')"
            @abort="chat.abortChat"
          >
            <template #scope-actions>
              <button
                class="ink-scope-action"
                type="button"
                :aria-label="SCOPE_BAR.currentFileAria"
                :title="currentFileScopeTitle"
                :disabled="!canAttachCurrentFile"
                data-testid="attach-current-file-btn"
                @click="attachCurrentFileToScope"
              >
                <n-icon size="14"><FilePlus /></n-icon>
                <span>{{ SCOPE_BAR.currentFileLabel }}</span>
              </button>
              <button
                class="ink-scope-action"
                type="button"
                :aria-label="SCOPE_BAR.workspaceAria"
                :title="SCOPE_BAR.workspaceTitle"
                @click="pickWorkspaceScope"
              >
                <n-icon size="14"><FolderPlus /></n-icon>
                <span>{{ SCOPE_BAR.workspaceLabel }}</span>
              </button>
              <button
                class="ink-scope-action"
                type="button"
                :aria-label="SCOPE_BAR.externalFileAria"
                :title="SCOPE_BAR.externalFileTitle"
                @click="pickExternalScope"
              >
                <n-icon size="14"><FileImport /></n-icon>
                <span>{{ SCOPE_BAR.externalFileLabel }}</span>
              </button>
              <button
                class="ink-scope-action"
                type="button"
                :aria-label="SCOPE_BAR.externalDirectoryAria"
                :title="SCOPE_BAR.externalDirectoryTitle"
                @click="pickExternalDirectoryScope"
              >
                <n-icon size="14"><Folder /></n-icon>
                <span>{{ SCOPE_BAR.externalDirectoryLabel }}</span>
              </button>
            </template>
          </ChatComposer>
        </ChatActionDock>
      </aside>
      <!-- 右栏收起后的图标轨：贴右缘常驻 48px，点击展开 -->
      <button v-if="!panelOpen" type="button" class="collapsed-rail collapsed-rail--right" title="展开面板" aria-label="展开面板" @click="panelOpen = true">
        <n-icon :size="16"><ChevronsLeft /></n-icon>
        <n-icon :size="18"><MessageCircle /></n-icon>
      </button>
    </div>

    <!-- Bottom Timeline：底部工具面板——常态只有 44px 摘要条（版本数与最近保存时刻），
         点开后展开到记忆高度与正文并列对照。默认折叠的取舍：版本历史是低频面板，
         常驻 340px 会吃掉窗口约 38% 的垂直空间，而垂直空间对写作应用最贵。 -->
    <div class="workspace-timeline" :class="{ 'is-open': timelineOpen }" :inert="workflow.panelOpen || undefined" :style="[timelineFontVars, timelineOpen ? { height: `${timelineHeight}px` } : null]">
      <div
        v-show="timelineOpen"
        class="resize-handle resize-handle--top"
        :class="{ 'is-dragging': draggingTimeline }"
        role="separator"
        aria-orientation="horizontal"
        tabindex="0"
        aria-label="调整底栏高度（方向键步进，Home 复位）"
        :aria-valuenow="Math.round(timelineHeight)"
        :aria-valuemin="timelineMinHeight()"
        :aria-valuemax="maxTimelineHeight()"
        @mousedown.prevent="startTimelineDrag($event)"
        @keydown="handleTimelineResizeKey"
      />
      <span v-show="timelineOpen" class="timeline-grip" aria-hidden="true" />
      <div class="timeline-bar">
        <div class="timeline-tabs" role="tablist" aria-label="底部工具栏">
          <button type="button" role="tab" aria-selected="true">版本历史</button>
        </div>
        <!-- 折叠态摘要（展开态隐藏）：面板收起时仍能读到「有多少版本、最近一次何时保存」 -->
        <span v-if="!timelineOpen" class="timeline-summary">{{ versionSummary || '暂无版本记录' }}</span>
        <button type="button" class="timeline-collapse" :aria-expanded="timelineOpen" :aria-label="timelineOpen ? '折叠底部栏' : '展开底部栏'" :title="timelineOpen ? shortcut('折叠底部栏（Ctrl+Alt+V）') : shortcut('展开底部栏（Ctrl+Alt+V）')" @click="toggleTimeline">
          <n-icon :size="16"><ChevronsDown v-if="timelineOpen" /><ChevronsUp v-else /></n-icon>
        </button>
      </div>
      <div v-show="timelineOpen" class="timeline-body">
        <VersionTimeline ref="versionTimelineRef" :revision="versionRevision" :busy="versionBusy" @restore="version => restoreVersion(version.versionId, version.filePath)"
          @view-diff="openVersionDiff" @view-current="handleViewCurrent" />
      </div>
    </div>

    <!-- Context Menu -->
    <div v-if="contextMenuState.visible" ref="contextMenuRef" class="tree-context-menu ink-context-menu" role="menu" :class="{ 'menu-flip': pathMenuFlip }" :style="contextMenuStyle" @click.stop @keydown="handleContextMenuKeydown">
      <template v-if="contextMenuState.node?.type === 'directory'">
        <button type="button" role="menuitem" @click="beginCreate('file')"><n-icon><FilePlus /></n-icon>新建文件</button>
        <button v-if="canCreateDirectory" type="button" role="menuitem" @click="beginCreate('directory')"><n-icon><FolderPlus /></n-icon>新建目录</button>
        <button v-if="contextMenuState.node?.path === CHAPTER_OUTLINE_DIR" type="button" role="menuitem" @click="openBatchGenerate"><n-icon><Wand /></n-icon>批量生成章节…</button>
        <button v-if="contextMenuState.node?.path === MAIN_TEXT_DIR" type="button" role="menuitem" @click="handleExportBook"><n-icon><Download /></n-icon>{{ bookExportUI.menuLabel }}</button>
        <div
          v-if="contextMenuState.node?.path === SCREENPLAY_BODY_DIR"
          class="submenu-trigger"
          @mouseenter="scriptExportSubmenuVisible = true"
          @mouseleave="scriptExportSubmenuVisible = false"
        >
          <button type="button" role="menuitem" aria-haspopup="true" @click="scriptExportSubmenuVisible = !scriptExportSubmenuVisible"><n-icon><Download /></n-icon>导出全剧 ▸</button>
          <div v-if="scriptExportSubmenuVisible" class="path-submenu">
            <button type="button" role="menuitem" @click="handleScriptExportAll('pdf')">PDF（标准剧本版式）</button>
            <button type="button" role="menuitem" @click="handleScriptExportAll('txt')">TXT（纯文本）</button>
            <button type="button" role="menuitem" @click="handleScriptExportAll('html')">HTML（可打印网页）</button>
          </div>
        </div>
        <div class="menu-divider" />
        <button type="button" role="menuitem" @click="handleExpandAll"><n-icon><ChevronsDown /></n-icon>展开全部</button>
        <button type="button" role="menuitem" @click="handleCollapseAll"><n-icon><ChevronsUp /></n-icon>折叠全部</button>
        <div class="menu-divider" />
        <div
          ref="pathSubmenuRef"
          class="submenu-trigger"
          @mouseenter="pathSubmenuVisible = true"
          @mouseleave="handlePathSubmenuMouseLeave"
        >
          <button type="button" role="menuitem" aria-haspopup="true" @click="pathSubmenuVisible = !pathSubmenuVisible" @keydown="handlePathSubmenuKeydown"><n-icon><Copy /></n-icon>复制路径 ▸</button>
          <div v-if="pathSubmenuVisible" class="path-submenu">
            <button type="button" role="menuitem" :title="pathValues.relative" @click="handleCopyPath('relative')"><span class="path-kind">相对路径</span><span v-if="pathValues.relative" class="path-value">{{ truncatePath(pathValues.relative, PATH_VALUE_MAX) }}</span></button>
            <button type="button" role="menuitem" :title="pathValues.absolute" @click="handleCopyPath('absolute')"><span class="path-kind">绝对路径</span><span v-if="pathValues.absolute" class="path-value">{{ truncatePath(pathValues.absolute, PATH_VALUE_MAX) }}</span></button>
            <button type="button" role="menuitem" :title="pathValues.name" @click="handleCopyPath('name')"><span class="path-kind">文件名</span><span v-if="pathValues.name" class="path-value">{{ truncatePath(pathValues.name, PATH_VALUE_MAX) }}</span></button>
          </div>
        </div>
        <template v-if="!contextMenuState.node?.virtual">
          <button type="button" role="menuitem" @click="handleCopyEntry()"><n-icon><Copy /></n-icon>复制</button>
          <button type="button" role="menuitem" @click="handleCutEntry()"><n-icon><Scissors /></n-icon>剪切</button>
        </template>
        <button v-if="clipboardEntry" type="button" role="menuitem" @click="handlePasteEntry()"><n-icon><Clipboard /></n-icon>粘贴</button>
        <template v-if="!contextMenuState.node?.virtual">
          <div class="menu-divider" />
          <button v-if="canRenameEntry" type="button" role="menuitem" :disabled="contextMenuEntryLocked" :title="contextMenuEntryLocked ? '已锁定，请先解除锁定' : ''" @click="handleRenameEntry"><n-icon><Pencil /></n-icon>重命名…</button>
          <button class="danger" type="button" role="menuitem" :disabled="contextMenuEntryLocked" :title="contextMenuEntryLocked ? '已锁定，请先解除锁定' : ''" @click="handleRemoveEntry"><n-icon><Trash /></n-icon>删除</button>
        </template>
      </template>
      <template v-else>
        <div
          ref="pathSubmenuRef"
          class="submenu-trigger"
          @mouseenter="pathSubmenuVisible = true"
          @mouseleave="handlePathSubmenuMouseLeave"
        >
          <button type="button" role="menuitem" aria-haspopup="true" @click="pathSubmenuVisible = !pathSubmenuVisible" @keydown="handlePathSubmenuKeydown"><n-icon><Copy /></n-icon>复制路径 ▸</button>
          <div v-if="pathSubmenuVisible" class="path-submenu">
            <button type="button" role="menuitem" :title="pathValues.relative" @click="handleCopyPath('relative')"><span class="path-kind">相对路径</span><span v-if="pathValues.relative" class="path-value">{{ truncatePath(pathValues.relative, PATH_VALUE_MAX) }}</span></button>
            <button type="button" role="menuitem" :title="pathValues.absolute" @click="handleCopyPath('absolute')"><span class="path-kind">绝对路径</span><span v-if="pathValues.absolute" class="path-value">{{ truncatePath(pathValues.absolute, PATH_VALUE_MAX) }}</span></button>
            <button type="button" role="menuitem" :title="pathValues.name" @click="handleCopyPath('name')"><span class="path-kind">文件名</span><span v-if="pathValues.name" class="path-value">{{ truncatePath(pathValues.name, PATH_VALUE_MAX) }}</span></button>
          </div>
        </div>
        <button type="button" role="menuitem" @click="handleCopyEntry()"><n-icon><Copy /></n-icon>复制</button>
        <button type="button" role="menuitem" @click="handleCutEntry()"><n-icon><Scissors /></n-icon>剪切</button>
        <button v-if="clipboardEntry" type="button" role="menuitem" :disabled="contextMenuEntryLocked" :title="contextMenuEntryLocked ? '目录已锁定，禁止粘贴' : ''" @click="handlePasteEntry()"><n-icon><Clipboard /></n-icon>粘贴</button>
        <div class="menu-divider" />
        <button v-if="canRenameEntry" type="button" role="menuitem" :disabled="contextMenuEntryLocked" :title="contextMenuEntryLocked ? '已锁定，请先解除锁定' : ''" @click="handleRenameEntry"><n-icon><Pencil /></n-icon>重命名…</button>
        <button
          v-if="contextMenuLockTarget"
          type="button"
          role="menuitem"
          :disabled="contextMenuLockInherited"
          :title="contextMenuLockInherited ? '上级目录已锁定，请解除上级目录锁定' : ''"
          :aria-label="contextMenuChapterLocked ? '解除锁定' : '锁定'"
          @click="toggleChapterLock"
        >
          <n-icon v-if="contextMenuChapterLocked"><LockOpen /></n-icon>
          <n-icon v-else><Lock /></n-icon>
          {{ contextMenuLockInherited ? '上级目录已锁定' : (contextMenuChapterLocked ? '解除锁定' : '锁定') }}
        </button>
        <button v-if="isBodyFileNode(contextMenuState.node) && !contextMenuChapterLocked" type="button" role="menuitem" @click="openArticleRewrite"><n-icon><Writing /></n-icon>文章重写…</button>
        <div class="menu-divider" />
        <button class="danger" type="button" role="menuitem" :disabled="contextMenuEntryLocked" :title="contextMenuEntryLocked ? '已锁定，请先解除锁定' : ''" @click="handleRemoveEntry"><n-icon><Trash /></n-icon>删除</button>
      </template>
    </div>

    <!-- 消息操作的文件影响面板：被丢弃范围含版本化写入时，执行对话动作前确认是否一并回滚文件 -->
    <MessageImpactDialog
      :show="chat.pendingImpact !== null"
      :plan="chat.pendingImpact?.plan ?? null"
      :rollback-available="chat.fileRollbackAvailable"
      @confirm="rollback => chat.resolvePendingImpact(rollback)"
      @cancel="chat.cancelPendingImpact()"
    />

    <!-- Dialogs（懒挂载：粘滞门见 stickyMounted，内部 n-modal show 承担显隐动画） -->
    <CreateEntryDialog
      v-if="stickyMounted.createEntry"
      v-model:visible="createDialogVisible"
      :type="createDialogType"
      :parent-path="createDialogParentPath"
      :submitting="createSubmitting"
      :error="createError"
      :directory-options="createDirOptions"
      :directory-options-loading="createDirOptionsLoading"
      :format-options="createFormatOptions"
      :project-kind="projectKind"
      :sibling-names="createSiblingNames"
      @confirm="handleCreateConfirm"
    />

    <n-modal v-model:show="workspaceScopeDialogVisible" title="选择工作空间文件" preset="card" class="ink-modal-md">
      <n-tree
        :data="workspaceScopeTreeData"
        key-field="path"
        label-field="name"
        children-field="children"
        :checked-keys="workspaceScopeCheckedKeys"
        @update:checked-keys="handleWorkspaceScopeCheckedKeys"
        checkable
        :cascade="true"
        :check-on-click="true"
        default-expand-all
        class="workspace-scope-tree"
      />
      <template #footer>
        <n-button @click="workspaceScopeDialogVisible = false">取消</n-button>
        <n-button type="primary" @click="confirmWorkspaceScope">确认选择</n-button>
      </template>
    </n-modal>

    <n-modal v-model:show="renameDialogVisible" title="重命名" preset="card" class="ink-modal-sm" :mask-closable="!renameSubmitting" :closable="!renameSubmitting" :close-on-esc="!renameSubmitting">
      <n-input v-model:value="renameInput" :disabled="renameSubmitting" @keydown.enter="handleRenameEnter" />
      <div v-if="renameError" class="rename-error">{{ renameError }}</div>
      <template #footer>
        <n-button :disabled="renameSubmitting" @click="cancelRename">取消</n-button>
        <n-button type="primary" :loading="renameSubmitting" @click="confirmRename">确认</n-button>
      </template>
    </n-modal>

    <CoverGenerateDialog v-if="stickyMounted.coverGenerate" :novel-id="novelId" />

    <!-- 全书改名（实体改名）对话框：命令面板「实体改名」命令唤起；懒挂载 + 粘滞门与其余对话框同款，
         旧名预填当前编辑区选中文本（超长/无选区留空手填，见 openRenameBook） -->
    <RenameDialog
      v-if="stickyMounted.renameBook"
      v-model:visible="renameBookVisible"
      :initial-old-name="renameBookOldName"
    />

    <ArticleRewriteDialog v-if="stickyMounted.articleRewrite" />
    <BatchGenerateDialog v-if="stickyMounted.batchGenerate" />
    <ProjectWritingParamsDialog
      v-if="stickyMounted.projectWritingParams"
      v-model:show="projectWritingParamsVisible"
      :kind="projectKind"
      @saved="handleProjectWritingParamsSaved"
    />
    <WorkflowStudio v-if="stickyMounted.workflow" :novel-id="novelId" :project-kind="projectKind" />
    <!-- Floating Writing Assistant：悬浮于编辑区中央的迷你对话框，与当前文件绑定。
         diff 审阅标签激活期隐藏：diff 标签占据编辑面且浮窗覆盖层会遮挡其头部操作按钮；
         工作流抽屉打开期同理隐藏（双 z-modal 恒序覆盖，浮窗拖拽手柄全部失效于抽屉之下）；
         floating.open 状态保留，切回文件标签/关抽屉即恢复显示 -->
    <FloatingAssistant
      v-if="stickyMounted.floating"
      :open="floatingVisible"
      :novel-id="novelId"
      @close="floating.closeDock()"
      @rollback="restoreVersion"
    />

    <!-- Command Palette -->
    <CommandPalette
      v-if="commandPaletteVisible"
      :visible="commandPaletteVisible"
      :mode="commandPaletteMode"
      :file-tree="editor.fileTree"
      :project-kind="projectKind"
      @close="commandPaletteVisible = false"
      @execute-command="handleCommandExecute"
      @open-file="handleCommandOpenFile"
    />

    <!-- 全局替换执行遮罩：替换飞行期间封锁编辑器输入与聊天面板写盘动作（与 AI 写入互斥）。
         键盘封锁双路径：tabindex=-1 + 激活即聚焦是第一道（指针拦截层不含焦点陷阱，Tab 仍可穿到下层
         CodeMirror）；handleEditorChange 对遮罩期 change 一律拒绝是第二道，兜底焦点逃逸后的键入 -->
    <div v-if="replaceOverlay" ref="replaceOverlayRef" class="replace-overlay" role="status" aria-live="assertive" tabindex="-1">
      <n-spin size="medium" />
      <span>正在替换…</span>
    </div>

    <n-modal v-model:show="replaceReportVisible" title="替换结果" preset="card" class="ink-modal-sm">
      <p class="replace-report-summary">{{ replaceReportSummary }}</p>
      <p v-if="replaceReportTruncatedNote" class="replace-report-summary replace-report-warn">⚠ {{ replaceReportTruncatedNote }}</p>
      <ul v-if="replaceReportSkipped.length > 0" class="replace-report-skipped">
        <li v-for="item in replaceReportSkipped" :key="item.path">
          <span class="replace-report-warn">⚠</span> {{ item.path }}（{{ item.reason }}）
        </li>
      </ul>
      <template #footer>
        <n-button type="primary" @click="replaceReportVisible = false">关闭</n-button>
      </template>
    </n-modal>

    <n-modal
      v-model:show="scriptPreviewOpen"
      preset="card"
      title="剧本预览"
      class="script-preview-modal"
      :bordered="false"
      :segmented="true"
    >
      <iframe
        v-if="scriptPreviewOpen"
        class="script-preview-frame"
        title="剧本预览"
        sandbox=""
        :srcdoc="scriptPreviewHtml"
      />
    </n-modal>

    <!-- 字号缩放中央 HUD（IDEA 式）：窗口正中浮出当前字号数字，纯展示不拦点击。
         不展示区域小字：区域由鼠标位置自证，标签是冗余噪音 -->
    <Transition name="font-hud">
      <div v-if="fontSizeHud" class="font-size-hud" role="status" aria-live="polite">
        <span class="font-hud-size">{{ fontSizeHud.size }}</span>
      </div>
    </Transition>
  </main>
</template>
<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
import { computed, nextTick, onMounted, onUnmounted, provide, reactive, ref, watch } from 'vue'
import { useMessage, type TreeOption } from 'naive-ui'
import {
  ArrowLeft, Files, Search, MessageCircle, Playlist, Settings,
  Plus, FolderPlus, Folder, FileImport, Refresh, Copy, Scissors, Clipboard,
  FilePlus, Pencil, Trash, ChevronsDown, ChevronsUp, ChevronsLeft, ChevronsRight, Wand, Writing, Download,
  // MapIcon 别名：避免遮蔽全局 Map 构造函数（remapOpenedTab 等处使用原生 Map）
  Palette, Map as MapIcon, Stack, Sitemap, Feather, Archive, Lock, LockOpen, AlertTriangle, History
} from '@vicons/tabler'
import { onBeforeRouteLeave, useRoute } from 'vue-router'
import type {
  EditorSelection,
  FileTreeNodeData,
  SubSessionCard,
  WorkTrack,
} from '@shared/types'
// 次级面板/diff 视图异步加载（白屏治理/开窗提速）：首帧只解析编辑区必需的同步依赖，
// 这些组件的 chunk 推迟到首次打开时拉取。宿主侧粘滞挂载门见下方 stickyMounted——
// 组件根内部自带 v-if/n-modal 的，宿主必须再加一道门，否则 defineAsyncComponent
// 在首次渲染即触发 chunk 加载，推迟失效
const CommandPalette = defineAsyncComponent(() => import('./CommandPalette.vue'))
const GlobalSearchPanel = defineAsyncComponent(() => import('./GlobalSearchPanel.vue'))
const IdeaDiffView = defineAsyncComponent(() => import('./IdeaDiffView.vue'))
// 图片预览面（图片标签激活时才挂载）：懒挂载推迟 chunk 到首次打开图片标签
const ImagePreview = defineAsyncComponent(() => import('./ImagePreview.vue'))
const MindmapEditor = defineAsyncComponent(() => import('./MindmapEditor.vue'))
const TimelineEditor = defineAsyncComponent(() => import('./TimelineEditor.vue'))
const CharacterGraphEditor = defineAsyncComponent(() => import('./CharacterGraphEditor.vue'))
// CodeMirror 家族只在打开文本标签时需要：异步装载把 ~834KB 从小说窗口首屏拆出去
// （树/标签/对话外壳先可见，编辑器画布按需到达；与 MindmapEditor/CharacterGraphEditor 同策略）
const EditorCanvas = defineAsyncComponent(() => import('../canvas/EditorCanvas.vue'))
import FileTabs from './FileTabs.vue'
import AiTaskBar from './AiTaskBar.vue'
import VersionTimeline from '../canvas/VersionTimeline.vue'
import type { VersionDiffResponse } from '@shared/types/version'
import type {
  AgentErrorPayload,
  DonePayload,
  ReasoningPayload,
  SubSessionEventPayload,
  TextDeltaPayload,
  ToolEventPayload,
} from '@shared/types/agent'
import { countWords } from '@shared/word-count'
import type { SelectionActionConfig } from '@shared/selection-actions'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
// 常量真源 defaults/constants.json（C() 配置读取）；多点消费键就近别名（模板绑定亦依赖）
const APP_NAME = C().app.name
const CHAPTER_OUTLINE_DIR = C().dirNames.chapterOutline
const DESIGN_DIR = C().dirNames.design
const DIFF_VERSION_PREFIX = C().routes.diffTabVersionPrefix
/** 版本历史文案段（回滚本次落盘一族；真源 constants ui.versionHistory） */
const ROLLBACK_UI = C().ui.versionHistory
const MAIN_OUTLINE_DIR = C().dirNames.mainOutline
const MAIN_TEXT_DIR = C().dirNames.mainText
const SCREENPLAY_OUTLINE_DIR = C().dirNames.screenplayOutline
const SCREENPLAY_BODY_DIR = C().dirNames.screenplayBody
const FORESHADOW_DIR = C().dirNames.foreshadow
/** 整书导出文案段（菜单项/成功与失败提示；真源 constants bookExport） */
const bookExportUI = C().bookExport
const MATERIAL_DIR = C().dirNames.material
const STORAGE_KEYS = C().storageKeys
const VOLUME_OUTLINE_DIR = C().dirNames.volumeOutline
const WORKSPACE_INSTRUCTIONS_FILE = C().paths.workspaceInstructionsFile
import { useSelectionActionsStore } from '../../stores/selectionActions'
import { useAgentSuggestionsStore } from '../../stores/agentSuggestions'
import type { FontSizeArea } from '@shared/font-sizes'
import { useFontSizeStore } from '../../stores/fontSize'
import { sidebarMinWidth, panelMinWidth, centerMinWidth, handleWidth, sidebarDefaultWidth, panelDefaultWidth, timelineMinHeight, timelineDefaultHeight, resizeKeyboardStepPx, minWidthFor, loadPanelWidth, savePanelWidth, loadCollapsed, saveCollapsed } from '../../utils/panel-geometry'
import { useFontSizeHud } from '../../composables/useFontSizeHud'
import DocumentOutline from './DocumentOutline.vue'
import ScriptScenePanel from './ScriptScenePanel.vue'
import ThemeModeToggle from '../theme/ThemeModeToggle.vue'
import SnipCaptureButton from '../snip/SnipCaptureButton.vue'
const CreateEntryDialog = defineAsyncComponent(() => import('./CreateEntryDialog.vue'))
const ArticleRewriteDialog = defineAsyncComponent(() => import('../writing/ArticleRewriteDialog.vue'))
const BatchGenerateDialog = defineAsyncComponent(() => import('../writing/BatchGenerateDialog.vue'))
const WorkflowStudio = defineAsyncComponent(() => import('../workflow/WorkflowStudio.vue'))
const CoverGenerateDialog = defineAsyncComponent(() => import('./CoverGenerateDialog.vue'))
const ScriptBlockEditor = defineAsyncComponent(() => import('./ScriptBlockEditor.vue'))
const ProjectWritingParamsDialog = defineAsyncComponent(() => import('./ProjectWritingParamsDialog.vue'))
const RenameDialog = defineAsyncComponent(() => import('./RenameDialog.vue'))
import FileTreeNode from './FileTreeNode.vue'
import { CATALOG_DESCRIPTIONS_KEY } from './injection-keys'
import ChatMessageList from '../chat/ChatMessageList.vue'
import MessageImpactDialog from '../chat/MessageImpactDialog.vue'
import ChatPanelHeader from '../chat/ChatPanelHeader.vue'
import ChatActionDock from '../chat/ChatActionDock.vue'
import ChatComposer from '../chat/ChatComposer.vue'
import PanelResizeHandle from '../chat/PanelResizeHandle.vue'
import SessionHistoryList from '../chat/SessionHistoryList.vue'
import { usePanelWidth } from '../../composables/usePanelWidth'
import { bindEscapeDispatcher, registerEscapeLayer } from '../../utils/escape-layers'
import { useEscapeClose } from '../../composables/useEscapeClose'
import { isCanvasZoomSurface } from '../../utils/canvas-wheel'
import { refillConvertedTextTab } from '../../utils/converted-tab-refill'
const FloatingAssistant = defineAsyncComponent(() => import('../floating/FloatingAssistant.vue'))
import { useCoverGeneration } from '../../composables/useCoverGeneration'
interface EditorCanvasController {
  revealMatchRange: (from: number, to: number) => void
  /** 滚动定位（1 基行号；调用侧负责换算，见 DocumentOutline 模板注释与证据跳转 Math.max(1, lineStart)） */
  scrollToLine: (line: number) => void
  currentVisibleLine: number
  /** 打开查找面板；返回是否真正打开（预览/对比标签下不适用，命令入口据此给可见提示） */
  openSearch: (focusReplace?: boolean) => boolean
  /** 焦点归还编辑器（全局替换遮罩/全局搜索面板关闭后的统一出口） */
  focusEditor: () => boolean
  /** 在当前选区插入文本（剧本场次导航快捷块）；返回是否插入成功 */
  insertText: (text: string) => boolean
}
import { useEditorStore, isVisualKind, type VisualTabTransition } from '../../stores/editor'
import { useWritingStore } from '../../stores/writing'
import { useChatStore } from '../../stores/chat'
import { useQuestionsStore } from '../../stores/questions'
import { useApprovalStore } from '../../stores/approval'
import { flushPendingSaveForPath, flushPendingSaves, flushPendingSavesUnder, hasPendingSaveForPath, hasPendingSaves } from '../../utils/pending-saves'
import { remapEditorSessionState } from '../../utils/editor-view-session'
import { baseName } from '../../utils/editor-paths'
import { useFloatingAssistantStore } from '../../stores/floatingAssistant'
import { useAiModeStore } from '../../stores/aiMode'
import { useStatusStore } from '../../stores/status'
import { useWorkflowStore } from '../../stores/workflow'
import { useAgentEvents, type FileChangePayload } from '../../composables/useAgentEvents'
import { useContextMenu } from '../../composables/useContextMenu'
import { useNovelNameEdit } from '../../composables/useNovelNameEdit'
import { MENU_OPEN_EVENT } from '../../composables/useContextMenuCoordinator'
import { useMacMenu } from '../../composables/useMacMenu'
import { useTheme } from '../../composables/useTheme'
import { useSaveTimers } from '../../composables/useSaveTimers'
import { notify } from '../../composables/useNotifications'
import { discreteMessage } from '../../composables/discrete'
import { useTreeSearch } from '../../composables/useTreeSearch'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { getDiffDraft, setDiffBaseline, setDiffDraft, dropDiffDraft, isDiffDraftDirty, versionDraftKey } from '../../composables/diffDrafts'
import type { SearchMatch, ReplaceInFilesInput, ReplaceFileResult } from '@shared/types/search'
import { collectHeadingLines } from '../../utils/markdown'
import { parseEditorViewMode, type EditorViewMode } from '../../utils/editor-view-mode'
import { outlineFormatOf, isOutlineGraphFormat, type FileFormatKind } from '@shared/outline-formats'
import { isScriptPath, parseScript, parseScriptUnitNumber, parseScriptUnitTitle } from '@shared/script-format'
import { scriptToHtml } from '@shared/script-export'
import { isCharacterGraphFileName } from '@shared/character-graph-format'
import { isImeComposing } from '../../utils/ime'
import { describeThrown, isMissingFileError } from '../../utils/errors'
import { copyTextToClipboard } from '../../utils/clipboard'
import { truncatePath } from '../../utils/text-truncate'
import { findTreeNode } from '../../utils/tree'
import { buildChapterIndex } from '../../utils/outline-chapters'
import { runBuiltinCommand } from '../../composables/useBuiltinCommand'
import { beginPointerSession } from '../../utils/pointer-session'

const route = useRoute()
const message = useMessage()
/** 保存进行中的动作让位提示（文案单一真源 constants uiMessages.saveBusyAction；
 *  重新加载 / 保留版本 / 保存 / 重试四个入口共用同一模板） */
function saveBusyMessage(action: string): string {
  return replacePlaceholder(C().uiMessages.saveBusyAction, '{action}', action)
}
/** 上下文挂载入口文案（真源 constants ui.contextScopeBar；列表窗全局助手共用同一组） */
const SCOPE_BAR = C().ui.contextScopeBar
/** 历史会话文案（两宿主共用：真源 globalAssistant.historyUi） */
const HISTORY_UI = C().globalAssistant.historyUi
const { confirm, confirmUnsaved } = useConfirmDialog()
const editor = useEditorStore()
const chat = useChatStore()
const questions = useQuestionsStore()
const approvals = useApprovalStore()
const floating = useFloatingAssistantStore()
const aiMode = useAiModeStore()
const workflow = useWorkflowStore()
const workflowTopbarTitle = computed(() => {
  if (!workflow.hasActiveRun) return '工作流'
  const progress = workflow.runProgress
  return `工作流运行中：已完成 ${progress.done}/${progress.total}（点击查看）`
})
const writing = useWritingStore()
const status = useStatusStore()
// 封面生成入口编排（模块级单例：EditorToolbar 右上角按钮与对话框共享同一开关；
// 粘滞门 stickyMounted.coverGenerate 见下方 watch）
const coverGeneration = useCoverGeneration()
const selectionActionsStore = useSelectionActionsStore()
void selectionActionsStore.load()
const agentSuggestionsStore = useAgentSuggestionsStore()
void agentSuggestionsStore.load()
const fontSizeStore = useFontSizeStore()
// 字号加载：工作空间 .inkmind/font-sizes.json（缺失/损坏回退出厂默认，删除工作空间内容即恢复出厂）
void fontSizeStore.load()
// 三区域缩放变量（sidebar/timeline 挂容器 :style；editor 经 EditorCanvas 的 --ink-fs-prose + --ink-editor-zoom 通道）
const sidebarFontVars = computed(() => fontSizeStore.varsFor('sidebar'))
const timelineFontVars = computed(() => fontSizeStore.varsFor('timeline'))
// 空态快捷建议随代理切换：右侧面板按当前代理取预设集合
const panelSuggestions = computed(() => agentSuggestionsStore.suggestionsFor(chat.currentAgentId))
const { theme, toggleTheme } = useTheme()

const editorCanvasRef = ref<EditorCanvasController | null>(null)
const scriptBlockEditorRef = ref<{ focusScene: (index: number) => void; focusLine: (line: number) => void; appendScene: () => void } | null>(null)
const sidebarOpen = ref(true)
const panelOpen = ref(false)
// ── 底部栏两态：常态折叠（44px 摘要条，把垂直空间还给正文），点开才展开到记忆高度。
// 默认值语义：无持久偏好 = 折叠；用户显式开合后按偏好恢复 ──
const timelineStoredPref = (() => { try { return localStorage.getItem(STORAGE_KEYS.versionTimelineCollapsed) } catch { return null } })()
const timelineOpen = ref(timelineStoredPref === 'false')
/** Markdown 编辑器视图模式（全局最近一次，跨标签记忆）：真源 localStorage（storageKeys.markdownViewMode）。
 *  非 markdown 标签不消费（EditorCanvas 内对非 markdown 强制 edit）；切换标签不复位（模式记忆语义） */
const markdownViewMode = ref<EditorViewMode>(parseEditorViewMode((() => {
  try { return localStorage.getItem(STORAGE_KEYS.markdownViewMode) } catch { return null }
})()))
/** split 首进折叠右栏的还原标记：true/false = 进入分屏前右栏的展开态；null = 无待还原状态。
 *  仅记录「进入分屏」那一刻的状态，退出分屏时仅在右栏仍被自动收拢（未被用户手动展开）的情况下恢复。 */
const panelOpenBeforeSplit = ref<boolean | null>(null)
/** 阻塞型交互卡在途（审批卡/问答卡）：模型正等用户裁决，任何收拢/惰性化都不得把它们藏起来——
 *  工作流抽屉的 inert 与分屏的右栏自动收拢都要让位（抽屉打开期间工作区保持可交互） */
const hasBlockingCards = computed(() => approvals.pending.length > 0 || questions.pending.length > 0)
watch(markdownViewMode, (mode, previous) => {
  try { localStorage.setItem(STORAGE_KEYS.markdownViewMode, mode) } catch { /* 存储不可用：模式记忆降级为会话内 */ }
  // 分屏需要中间编辑区宽度：进入时收拢右栏（窗口 minWidth 1280 下不折叠则编辑区仅 ~620px，
  // 压在分屏阈值线上「勉强可用」，设计 §3）；退出时恢复进分屏前的展开态。
  if (mode === 'split' && previous !== 'split') {
    panelOpenBeforeSplit.value = panelOpen.value
    // 有待作答的问答卡或待裁决的审批卡时不自动收拢：模型正被阻塞，隐藏面板会让用户无从处理
    if (!hasBlockingCards.value) panelOpen.value = false
  } else if (mode !== 'split' && previous === 'split') {
    const restore = panelOpenBeforeSplit.value
    panelOpenBeforeSplit.value = null
    // 分屏期间用户手动展开过（右栏已开）则不强行收拢，只恢复「被自动收拢」的情形
    if (restore === true && !panelOpen.value) panelOpen.value = true
  }
})
const selection = ref<EditorSelection | null>(null)
// 浮窗写作助手实时跟随选区
watch(selection, value => {
  floating.setSelection(value)
}, { immediate: true })
const versionRevision = ref(0)
// diff 标签 id 前缀：单一来源在 defaults/constants.json routes 段
/** 恢复进行中：同一时间只允许一个回滚请求，按钮 loading 与重入保护共用 */
const versionBusy = ref(false)
/** 新建会话在途闸：无消息时跳过确认，双击会并发轮换两次会话（历史里多出一条空条目） */
const newSessionBusy = ref(false)
const versionTimelineRef = ref<InstanceType<typeof VersionTimeline> | null>(null)
/** 折叠态摘要条文案（版本数 + 最近保存时刻）：格式化单源在 VersionTimeline.summary，
 *  空列表/加载中为空串，模板降级为「暂无版本记录」 */
const versionSummary = computed(() => versionTimelineRef.value?.summary ?? '')
function toggleTimeline() {
  timelineOpen.value = !timelineOpen.value
}
const fileChangeReadSequences = new Map<string, number>()
/** 磁盘分叉已告知的文件（handleFileChange 的 dirty 早退分支按 path 去重防刷屏；
 *  成功回读或标签关闭后清除——否则脏分叉文件关标签即漏 path，长会话缓慢累积）
 *  改为 reactive Set 驱动 UI 常驻横幅（§一-34：磁盘外部更新后保存静默覆盖） */
const diskDivergencePaths = reactive(new Set<string>)
/** 图片标签的外部刷新代际（path → 递增号）：图片没有可写缓冲，磁盘变化时重挂预览组件即可重读 */
const imageRevisions = reactive<Record<string, number>>(Object.create(null))
/** 本视图最近落盘内容（path → 有界内容列表）：save 回声事件迟到/乱序落到下一 dirty 窗口时，
 *  以「磁盘内容 == 任一自写内容」兜底判别自回声，避免假分叉横幅拦截自动保存（§一-34 竞态补漏）。
 *  单槽会在连续保存（结构模式改字段后立刻 Enter 新块）时被后一次内容覆盖，前一次回声到达即误判分叉。 */
const lastSelfWriteContents = new Map<string, string[]>()
const SELF_WRITE_MEMORY = 8

function rememberSelfWrite(path: string, content: string): void {
  const list = lastSelfWriteContents.get(path) ?? []
  if (list[list.length - 1] !== content) list.push(content)
  if (list.length > SELF_WRITE_MEMORY) list.splice(0, list.length - SELF_WRITE_MEMORY)
  lastSelfWriteContents.set(path, list)
}

/** 自写内容命中：保留记忆供同一保存的多条回声/树刷新事件使用，不因一次命中就丢失判别依据 */
function isSelfWriteContent(path: string, content: string): boolean {
  return lastSelfWriteContents.get(path)?.includes(content) === true
}

function clearSelfWrite(path: string): void {
  lastSelfWriteContents.delete(path)
}
/** 按标签串行化落盘：同一文件的前一次写盘未回执时，后一次必须等它完成再读 CAS 基准；
 *  否则快速连续编辑（结构模式改字段后立刻 Enter 新块）会让第二次写入拿着旧基准撞出假分叉横幅 */
const tabWriteChains = new Map<string, Promise<boolean>>()

/** §一-34：当前活动标签是否存在磁盘分叉（外部更新而本视图有未保存修改）。
 *  视觉标签（diff/图片/档案）没有可写文本缓冲：分叉横幅的处置按钮都作用于「活动标签的缓冲」，
 *  在这些标签上显示横幅会把 diff 标签的同名 path 当成文件缓冲（「保留我的版本」会写出空内容），
 *  故只在文件标签上呈现；用户切回文件标签即恢复可见。 */
const activeTabHasDiskDivergence = computed(() => {
  const tab = activeTab.value
  return !!tab && !isVisualKind(tab) && diskDivergencePaths.has(tab.path)
})

/** §一-34：重新加载磁盘版本（丢弃用户未保存修改）——破坏性操作，先确认 */
async function reloadDiskVersion() {
  const tab = activeTab.value
  if (!tab || isVisualKind(tab)) return
  // 在途写盘不得并发重载：写盘回执会把磁盘基准回填成旧内容，重载后的内容反而被判成脏
  if (editor.editorContents[tab.id]?.saveState === 'saving') {
    message.warning(saveBusyMessage('重新加载'))
    return
  }
  const ok = await confirm({
    title: '重新加载磁盘版本',
    content: `将丢弃「${tab.name}」中尚未保存的修改并载入磁盘内容，确定继续吗？`,
    positiveText: '丢弃并重新加载',
    negativeText: '取消',
  })
  if (!ok) return
  // 确认框等待期间自动保存可能已启动（300ms 防抖在对话框打开时照样到点）：应用重载结果前
  // 再查一次在途写盘与标签存活，否则写盘回执会把磁盘基准回填成新内容，而缓冲已被旧磁盘内容替换，
  // 下一次按键就把旧内容覆盖回去（静默丢失最近一次保存）
  const tabState = editor.editorContents[tab.id]
  if (!tabState) return
  if (tabState.saveState === 'saving') {
    message.warning(saveBusyMessage('重新加载'))
    return
  }
  try {
    const result = await window.inkmind.editor.readFile(tab.path)
    const latestState = editor.editorContents[tab.id]
    // 等待期间标签可能已关闭（读盘回来后不得重建幽灵缓冲）或在途写盘已启动
    if (!latestState) return
    if (latestState.saveState === 'saving') {
      message.warning(saveBusyMessage('重新加载'))
      return
    }
    // 重载即丢弃本地未保存版本：在途防抖排程必须一并取消，否则它会在重载后把旧缓冲写回磁盘
    saveTimers.cancelPending(tab.id)
    editor.setTabContent(tab.id, result.content, false)
    // 重新加载后磁盘事实 = 读到的内容（下一轮 CAS 的基准）
    editor.setTabDiskContent(tab.id, result.content)
    // 程序化读盘：整篇外部内容不得计入「今日码字」（与 selectNode/ensureTabForPath 同口径）
    syncWordCountBaseline(tab.path, result.content)
    diskDivergencePaths.delete(tab.path)
    message.success(C().uiMessages.editorDiskVersionReloaded)
  } catch (error) {
    message.error(`重新加载失败：${describeThrown(error)}`)
  }
}

/** §一-34：保留用户版本并覆盖磁盘（解除分叉警告，允许保存） */
async function keepMyVersion() {
  const tab = activeTab.value
  // 视觉标签没有可写缓冲（diff 标签的 path 与真实文件同名）：写入会取到空内容并截断磁盘文件。
  // 横幅本身也已对视觉标签隐藏，此处是防直调/状态竞态的第二道守卫
  if (!tab || isVisualKind(tab)) return
  if (editor.editorContents[tab.id]?.saveState === 'saving') {
    message.warning(saveBusyMessage('保留版本'))
    return
  }
  // 「保留我的版本」= 用户明确授权覆盖 → 写前比较（CAS）的基准必须刷新为**当前磁盘内容**，
  // 否则会拿陈旧基准判成冲突（用户已授权，不该再拦一次）。
  try {
    const current = await window.inkmind.editor.readFile(tab.path)
    editor.setTabDiskContent(tab.id, current.content)
  } catch {
    // 磁盘读不到（文件已被删/移动）：抹掉基准 → 这次不做写前比较（别把「文件没了」误报成「被改过」）
    editor.setTabDiskContent(tab.id, undefined)
  }
  // 明确授权覆盖 = 这次写入现在就该发生：分叉前失败的自动保存已消费掉防抖定时器，
  // 只清横幅不补写会让「已保留」的版本停在内存里（再次编辑前没有任何在途保存）。
  // 横幅要等写盘成功后再撤：写盘在途时撤掉会让用户/测试误以为已落定并再触发一次保存。
  // 分叉前最后一次键入排的防抖保存可能仍挂着（横幅出现得比 300ms 防抖更快）：先取消，
  // 否则它会在本次立即写入之后迟到重写一次——若外部此时又改了盘，就会把刚裁决好的干净
  // 标签重新打成 dirty/分叉（DD-05 的「静默同步」被迟到的自写弄成假冲突）。
  saveTimers.cancelPending(tab.id)
  diskDivergencePaths.add(tab.path)
  const saved = await writeTab(tab.id, tab.path, undefined, { allowDivergence: true })
  if (saved) {
    diskDivergencePaths.delete(tab.path)
    message.info(C().uiMessages.editorKeptMyVersion)
  }
}

const workspaceScopeDialogVisible = ref(false)

// ── IDEA Find in Files（Ctrl+Shift+F / R）编排状态 ──
interface GlobalSearchPanelController {
  open: (mode: 'find' | 'replace', prefill?: string) => void
  close: () => void
  markResults: (results: ReplaceFileResult[]) => void
  /** 面板是否打开：宿主 Escape 仲裁兜底层判定（焦点在面板外时面板自身收不到 Esc） */
  isVisible: () => boolean
}
const globalSearchPanelRef = ref<GlobalSearchPanelController | null>(null)
/** 替换执行遮罩：飞行期间双路径封锁编辑器输入（遮罩指针拦截+焦点收纳、handleEditorChange 拒绝）与聊天写盘动作（与 AI 写入互斥，见 GlobalSearchPanel execute-replace 编排） */
const replaceOverlay = ref(false)
const replaceOverlayRef = ref<HTMLElement | null>(null)
const replaceReportVisible = ref(false)
const replaceReportSummary = ref('')
const replaceReportSkipped = ref<Array<{ path: string; reason: string }>>([])
/** 替换截断提示（editor.ui.replaceTruncatedNote 插值 {count}=被截断文件数）：非空时随替换结果报告展示 */
const replaceReportTruncatedNote = ref('')

function handleQuickPrompt(text: string) {
  void chat.sendMessage(text, editor.activeFilePath ? { sourcePath: editor.activeFilePath } : {})
}

// ── 子会话视图的宿主侧落点（交互坞来源 chip 与「回复子会话」）──
/** ChatMessageList 的组件引用：子会话视图的进入由组件内部持有（卡片点击），
 *  宿主只保留「答复提交后收起子会话视图」的退出入口（leaveSubSession） */
const chatListRef = ref<InstanceType<typeof ChatMessageList> | null>(null)

/** 「回复子会话」提交：答复作为主会话 user 消息发出（子会话自身无提问权），
 *  受理后收起子会话视图，让用户立刻在主会话里看到自己那条消息落在哪；返回是否受理
 *  （未受理时 SubSessionView 保留草稿，不丢用户刚写的答复） */
async function handleReplySubSession(_sub: SubSessionCard, text: string): Promise<boolean> {
  const sent = await chat.sendMessage(text, editor.activeFilePath ? { sourcePath: editor.activeFilePath } : {})
  if (!sent) {
    discreteMessage.warning('答复未发出（当前代理无可用模型或会话已中止），请检查后重试。')
    return false
  }
  chatListRef.value?.leaveSubSession()
  return true
}

const workspaceScopeCheckedKeys = ref<string[]>([])
const workspaceScopeTreeData = computed<TreeOption[]>(() => {
  const prepare = (node: FileTreeNodeData): TreeOption | null => {
    // AGENTS.md 由主进程恒注入（agent-instructions 插件的工作区指令基线），不在选择对话框展示
    if (node.type === 'file' && node.path === WORKSPACE_INSTRUCTIONS_FILE) {
      return null
    }
    // 非文本文件（图片/二进制等）注入 AI 上下文后 read_file 一律被拒（仅支持文本预览），
    // 选择对话框只呈现可注入子集——与左侧目录树（磁盘全貌）职责不同，此处按用途收窄
    if (node.type === 'file' && node.text === false) {
      return null
    }
    const children = node.children
      ? node.children.map(prepare).filter((n): n is TreeOption => n !== null)
      : undefined
    return {
      ...node,
      ...(children !== undefined ? { children } : {}),
    } as TreeOption
  }
  return editor.fileTree
    .map(prepare)
    .filter((n): n is TreeOption => n !== null)
})
// 文件树搜索：过滤 + ↑↓/Enter/Esc 键盘导航（useTreeSearch 单一实现，高亮经 search-active-path 下发）
// 目录命中 Enter/点击：selectNode 对目录仅置 selectedPath 无可见效果，改走 toggleNode 展开/折叠（键盘导航有反馈）
const treeSearch = useTreeSearch(computed(() => editor.fileTree), node => {
  if (node.type === 'file') void selectNode(node)
  else toggleNode(node)
})
const treeSearchQuery = treeSearch.query
const treeSearchActivePath = treeSearch.activePath
const filteredTree = treeSearch.displayTree
// 键盘导航的命中项必须滚进视野：过滤后命中几十条时，高亮走出侧栏就等于「按键没反应」
// （与 revealPathInTree 的 scrollIntoView 同口径，只在本组件持有 DOM 引用时执行）
watch(treeSearchActivePath, path => {
  if (!path) return
  void nextTick(() => {
    document.querySelector(`.sidebar-tree [data-tree-path="${CSS.escape(path)}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  })
})
function handleTreeSearchKeydown(event: KeyboardEvent) {
  treeSearch.handleKeydown(event)
}
/** 用量条压缩出口（§二-19）：warning/critical 档点亮的压缩按钮直达，复用斜杠命令执行面 */
async function handleCompressContext() {
  await runBuiltinCommand(chat, '/compact', 'compact')
}

/** 历史会话开合：列表态独占右栏中段，关闭即回实时视图 */
function handleToggleHistory(): void {
  if (chat.historyOpen) chat.closeHistory()
  else chat.openHistory()
}

/** 顶栏「问 AI」入口：展开右栏并把焦点交给对话输入框（空预填只聚焦、不代发） */
function openAssistantComposer(): void {
  panelOpen.value = true
  chat.requestPrefill('')
}

/** 新建会话为破坏性动作（中止在途任务 + 清空全部本地消息，旧会话沉淀为可切回的历史条目）：
 *  有任务或有历史时二次确认 */
async function handleNewSession() {
  if (newSessionBusy.value) return
  newSessionBusy.value = true
  try {
    if (chat.hasActiveChat || chat.messages.length > 0) {
      const ok = await confirm({
        title: '新建会话',
        content: chat.hasActiveChat ? '将中止当前生成任务，并清空全部聊天记录（当前会话会存入历史，可随时切回）。' : '将清空全部聊天记录（当前会话会存入历史，可随时切回）。',
        positiveText: '新建会话',
        negativeText: '取消',
      })
      if (!ok) return
    }
    await chat.newSession()
  } finally {
    newSessionBusy.value = false
  }
}
/** 历史会话切换：有在途任务时先确认（store 会中止当前生成以换现场，不能静默丢弃用户正在等的回复） */
async function handleSwitchHistory(id: string): Promise<void> {
  if (chat.hasActiveChat) {
    const ok = await confirm({
      title: HISTORY_UI.switchActiveTitle,
      content: HISTORY_UI.switchActiveConfirm,
      positiveText: HISTORY_UI.switchActivePositive,
      negativeText: '继续等待',
    })
    if (!ok) return
  }
  await chat.switchHistorySession(id)
}

/** 切换代理保留同一会话（跨代理上下文以文字稿交接，历史条目可随时切回）：有历史时同口径二次确认 */
async function handleSwitchAgent(agentId: string) {
  if (agentId === chat.currentAgentId) return
  if (chat.hasActiveChat || chat.messages.length > 0) {
    const agent = chat.agents.find(a => a.agentId === agentId)
    const ok = await confirm({
      title: '切换代理',
      content: `当前对话会以文字稿交接给「${agent?.label ?? agentId}」，历史保留并可随时切回。`,
      positiveText: '切换代理',
      negativeText: '取消',
    })
    if (!ok) return
  }
  await chat.switchAgent(agentId)
}
const catalogDescriptions = ref<Record<string, string>>({})

const sidebarCollapsed = ref(loadCollapsed(STORAGE_KEYS.sidebarCollapsed, false))
const panelCollapsed = ref(loadCollapsed(STORAGE_KEYS.panelCollapsed, false))
// 底栏高度与侧栏宽度同口径持久化（loadPanelWidth/savePanelWidth）；载入只钳下限，上限随视口收敛。
// 底栏是垂直尺寸、上限按视口高的一半，与两侧水平面板的宽度模型不同，故不归 usePanelWidth 管辖
const timelineHeight = ref(loadPanelWidth(STORAGE_KEYS.timelineHeight, timelineDefaultHeight(), timelineMinHeight()))

// 两侧水平面板宽度：裸 ref 由本组件持有（两侧上限互相依赖对方的当前宽度，两个 ref 必须在
// 上限函数首次求值前就存在），拖拽/键盘/持久化/视口围栏统一走 composables/usePanelWidth。
// 工作台传 clampOnResize:false——收敛顺序（右侧先让位、再左侧）由下方 fitWidthsToViewport 统一编排，
// 两侧各自独立收敛会按读到的新旧宽度互相挤压
const sidebarWidth = ref(loadPanelWidth(STORAGE_KEYS.sidebarWidth, sidebarDefaultWidth(), sidebarMinWidth()))
const panelWidth = ref(loadPanelWidth(STORAGE_KEYS.panelWidth, panelDefaultWidth(), panelMinWidth()))
// 2.0 workspace-body 水平 chrome 与 CSS 同步：padding 10px×2 + gap 10px×4（两个 aside 常驻为
// 零宽 flex 项、左右各两枚项恒定，共 5 项 4 缝）+ 收起态图标轨宽（variables.scss --ink-rail-w）。
const WORKSPACE_BODY_CHROME_PX = 20 + 10 * 4
const COLLAPSED_RAIL_WIDTH_PX = 48
/** 某侧当前可用的最大宽度：视口宽 − workspace-body chrome − 编辑区保底 − 自身手柄 − 另一侧占宽。
 *  另一侧展开 = 面板宽 + 手柄，收起 = 图标轨 48（原实现漏掉轨道与 2.0 padding/gap，拖到上限时
 *  flex 收缩把实际 DOM 宽度压小，持久化宽度与所见不一致）。下限为该侧最小宽度，防止极窄视口负值 */
function maxWidthFor(side: 'sidebar' | 'panel'): number {
  const otherOpen = side === 'sidebar' ? panelOpen.value : sidebarOpen.value
  const otherWidth = side === 'sidebar' ? panelWidth.value : sidebarWidth.value
  const otherUsed = otherOpen ? otherWidth + handleWidth() : COLLAPSED_RAIL_WIDTH_PX
  const used = centerMinWidth() + handleWidth() + otherUsed + WORKSPACE_BODY_CHROME_PX
  return Math.max(minWidthFor(side), window.innerWidth - used)
}
const sidebarController = usePanelWidth({
  width: sidebarWidth,
  storageKey: STORAGE_KEYS.sidebarWidth,
  defaultWidth: sidebarDefaultWidth(),
  minWidth: sidebarMinWidth(),
  maxWidth: () => maxWidthFor('sidebar'),
  anchor: 'left',
  clampOnResize: false,
})
const panelController = usePanelWidth({
  width: panelWidth,
  storageKey: STORAGE_KEYS.panelWidth,
  defaultWidth: panelDefaultWidth(),
  minWidth: panelMinWidth(),
  maxWidth: () => maxWidthFor('panel'),
  clampOnResize: false,
})
const draggingLeft = sidebarController.dragging
const draggingRight = panelController.dragging
// 折叠状态统一持久化：覆盖面板 X 按钮、revealPathInTree/FloatingAssistant 联动等所有切换路径，
// 避免"最后所见状态"与重启恢复状态漂移
watch(sidebarOpen, open => {
  saveCollapsed(STORAGE_KEYS.sidebarCollapsed, !open)
  // 展开瞬间按当前视口收敛宽度：刚展开的一侧尽量保留记忆宽度，另一侧先让位
  if (open) fitWidthsToViewport('sidebar')
})
watch(panelOpen, open => {
  saveCollapsed(STORAGE_KEYS.panelCollapsed, !open)
  if (open) fitWidthsToViewport('panel')
})
// 预填请求到达即展开右侧 AI 面板（档案「AI 修复」等跨组件入口）：草稿由 ChatInput 消费填入
watch(() => chat.prefillRequest, request => {
  if (request) panelOpen.value = true
})
watch(timelineOpen, open => { saveCollapsed(STORAGE_KEYS.versionTimelineCollapsed, !open) })

// ── 右栏外壳：宽度随 :style 下发，两个 CSS 变量挂在工作空间根（覆盖两侧手柄与右栏消息流） ──
const panelTitle = 'AI 助手'
const sidebarHandleLabel = '文件浏览栏'
const panelHandleLabel = 'AI 助手栏'
/** 根级 CSS 变量：手柄视觉宽（两侧手柄组件读它）。
 *  挂根而非各面板，右侧面板展开/收起时两侧手柄的视觉宽度都一致 */
const shellStyle = computed(() => ({
  '--ink-panel-handle-width': `${handleWidth()}px`,
}))
const panelStyle = computed(() => ({ width: `${panelWidth.value}px` }))

function clampSide(side: 'sidebar' | 'panel') {
  const open = side === 'sidebar' ? sidebarOpen.value : panelOpen.value
  if (!open) return
  ;(side === 'sidebar' ? sidebarController : panelController).clamp()
}

/** 视口变窄或某一侧展开后，回收超出编辑区保底的宽度。
 * justOpened：先让另一侧让位，保证刚展开的一侧尽量保留记忆宽度；
 * 窗口缩小（无 justOpened）：先收右侧面板，再收左侧目录树 */
function fitWidthsToViewport(justOpened?: 'sidebar' | 'panel') {
  if (justOpened) {
    clampSide(justOpened === 'sidebar' ? 'panel' : 'sidebar')
    clampSide(justOpened)
    return
  }
  clampSide('panel')
  clampSide('sidebar')
}

// addEventListener 会把 Event 传进首参：包一层，避免误入 fitWidthsToViewport 的 justOpened 分支
function handleViewportResize() {
  fitWidthsToViewport()
  clampTimelineHeight()
  // 视口变化后菜单坐标失效：直接收起（与 IDEA 同口径，避免浮在无关位置）
  if (contextMenuState.value.visible) closeContextMenu()
}


// ── 底栏顶缘拖拽调高（IDEA 工具窗口 splitter）：与两侧手柄同监听装配，方向为垂直 ──
const draggingTimeline = ref(false)
let timelineDragCleanup: (() => void) | null = null
/** 底栏高度上限：视口高度的一半——拖拽再高编辑区也保留至少一半，底栏永不占满整个编辑区 */
function maxTimelineHeight(): number {
  return Math.max(timelineMinHeight(), Math.floor(window.innerHeight / 2))
}
function clampTimelineHeight() {
  timelineHeight.value = Math.min(timelineHeight.value, maxTimelineHeight())
}
function startTimelineDrag(e: MouseEvent) {
  cleanupTimelineDrag()
  draggingTimeline.value = true
  const startY = e.clientY
  const startHeight = timelineHeight.value
  const onMove = (ev: MouseEvent) => {
    // 自愈守卫与两侧同口径：标记丢失后残留监听不再改写高度
    if (!draggingTimeline.value) return
    // 指针上移 = 底栏顶缘上移 = 高度增大
    timelineHeight.value = Math.min(maxTimelineHeight(), Math.max(timelineMinHeight(), startHeight + (startY - ev.clientY)))
  }
  const onUp = () => {
    draggingTimeline.value = false
    savePanelWidth(STORAGE_KEYS.timelineHeight, timelineHeight.value)
    cleanupTimelineDrag()
  }
  timelineDragCleanup = beginPointerSession(onMove, onUp)
}
function cleanupTimelineDrag() {
  const cleanup = timelineDragCleanup
  timelineDragCleanup = null
  draggingTimeline.value = false
  cleanup?.()
}

/** 底栏顶缘手柄的键盘等价路径（B5）：上方向=加高、Home 复位缺省，与拖拽收尾同口径落盘。
 *  两侧水平面板的键盘路径在各自 usePanelWidth 控制器内（锚缘语义不同，不在本函数分派）。
 *  未处理的键不 preventDefault（Tab/Esc 等焦点与层级链不受影响） */
function handleTimelineResizeKey(event: KeyboardEvent) {
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home') event.preventDefault()
  else return
  if (event.key === 'Home') {
    timelineHeight.value = timelineDefaultHeight()
    clampTimelineHeight()
  } else {
    const delta = event.key === 'ArrowUp' ? resizeKeyboardStepPx() : -resizeKeyboardStepPx()
    timelineHeight.value = Math.min(maxTimelineHeight(), Math.max(timelineMinHeight(), timelineHeight.value + delta))
  }
  savePanelWidth(STORAGE_KEYS.timelineHeight, timelineHeight.value)
}

// ── Command Palette, Font Size, Focus Mode ──
const commandPaletteVisible = ref(false)
const commandPaletteMode = ref<'files' | 'commands'>('files')
// 全书改名对话框开关与旧名预填（命令面板 rename-book 命令唤起；粘滞门 stickyMounted.renameBook 见下方 watch）
const renameBookVisible = ref(false)
const renameBookOldName = ref('')
// 编辑区字号：单一真源 fontSize store（ctrl+滚轮/ctrl+=/设置页三路写入，工作空间持久化）
const editorFontSize = computed(() => fontSizeStore.fontSizes.editor)

/** ctrl+滚轮命中的缩放区域：按事件目标所在容器判定，三区独立（IDEA 交互）；右侧对话面板等其余区域不缩放 */
function fontSizeAreaFor(target: EventTarget | null): FontSizeArea | null {
  if (!(target instanceof Element)) return null
  // 画布面（思维导图/角色关系图/时间轴）自己接管 Ctrl+滚轮做缩放：字号缩放不得抢
  if (isCanvasZoomSurface(target)) return null
  if (target.closest('.workspace-sidebar')) return 'sidebar'
  if (target.closest('.workspace-timeline')) return 'timeline'
  if (target.closest('.workspace-center')) return 'editor'
  return null
}

// capture 阶段拦截：先于 CodeMirror/Naive UI 内部滚动处理；passive:false 才能 preventDefault 抑制页面缩放语义
function handleCtrlWheel(event: WheelEvent) {
  if (!event.ctrlKey && !event.metaKey) return
  const area = fontSizeAreaFor(event.target)
  if (!area) return
  event.preventDefault()
  event.stopPropagation()
  if (event.deltaY === 0) return
  fontSizeStore.step(area, event.deltaY < 0 ? 1 : -1)
  flashFontSizeHud(area)
}

// ── 字号缩放中央 HUD（IDEA 式）：组合式内聚状态/防抖/卸载收口 ──
const { fontSizeHud, flashFontSizeHud, clearFontSizeHudTimer } = useFontSizeHud()

let unsubscribeWorkflow: (() => void) | undefined
let unsubscribeRendererConfig: (() => void) | undefined
/** 目录监听事件（fs.watch 递归）：外部编辑器/脚本直接改盘时，打开中的标签按磁盘内容同步 */
let unsubscribeTreeChanged: (() => void) | undefined
let treeChangeSyncTimer: number | undefined
const pendingTreeChangePaths = new Set<string>()
/** 用户主动重命名/移动的源路径（含子树）：期间树刷新不得把这些路径上的标签当作失效标签关闭 */
const remappingPaths = new Set<string>()
function isRemappingPath(path: string): boolean {
  for (const root of remappingPaths) {
    if (path === root || path.startsWith(`${root}/`)) return true
  }
  return false
}
// 图片落盘推送（IMAGE_GENERATED）的退订句柄：生图产物（封面设计/工具产图）即时进树。
// fs.watch 建树监听创建失败时主进程降级「无监听」（window-manager），本订阅是该场景下
// 图片产物入树的唯一通道——不订阅则「聊天图片结果卡与文件树刷新消费」的推送契约落空
let unsubscribeImageGenerated: (() => void) | undefined
provide(CATALOG_DESCRIPTIONS_KEY, catalogDescriptions)

// 书号解耦：路由参数是随机目录 ID（终身不变），展示名单独经 WORKSPACE_GET_NOVEL 反查记录。
// novelId 供全部 IPC/store 键消费（这些调用传的本就是 id，语义零变化）；
// novelDisplayName 只进 UI（面包屑/aria），WORKSPACE_NOVELS_CHANGED 广播驱动刷新（列表页改名同步）
const novelId = computed(() => String(route.params.id || ''))
const novelDisplayName = ref(C().app.untitledNovelName)
/** 作品类型创建后固化：供底栏文案/命令面板过滤/新建落点按小说或剧本区分 */
const projectKind = ref<WorkTrack>('novel')
const isScreenplayProject = computed(() => projectKind.value === 'screenplay')
const projectWritingParamsVisible = ref(false)
const writingParamsRevision = ref(0)
function handleProjectWritingParamsSaved(): void {
  writingParamsRevision.value += 1
}
watch(projectKind, kind => floating.setProjectKind(kind), { immediate: true })
// 同一工作台组件在 /novel/:id 切换作品时同步会话域（store 单例不能沿用上一部作品的会话状态）
watch(novelId, id => {
  if (!id) return
  chat.setNovelId(id)
  workflow.selectNovel(id)
  void loadNovelDisplayName()
  void chat.loadAgents()
})
let unsubscribeNovelsChanged: (() => void) | undefined
async function loadNovelDisplayName(): Promise<void> {
  if (!novelId.value) return
  try {
    const result = await window.inkmind.workspace.getNovel({ novelId: novelId.value })
    if (result.novel?.name?.trim()) novelDisplayName.value = result.novel.name
    if (result.novel) projectKind.value = result.novel.kind ?? 'novel'
  } catch (e) {
    // 展示名读取失败不阻断工作台（面包屑停留占位名）；console.error 经 main.ts 转发落盘
    console.error('[EditorLayout] 书籍展示名读取失败:', describeThrown(e))
  }
}
void loadNovelDisplayName()
unsubscribeNovelsChanged = window.inkmind.workspace.onNovelsChanged(() => { void loadNovelDisplayName() })
onUnmounted(() => { unsubscribeNovelsChanged?.() })

// ── 书名内联编辑（面包屑点击进入输入态；Enter/blur 提交，Esc 取消）：组合式内聚状态与提交 ──
const { NOVEL_NAME_MAX_LENGTH, editingName, nameDraft, setNameInputRef, startNameEdit, cancelNameEdit, commitNameEdit } = useNovelNameEdit(novelId, novelDisplayName)
/** 面包屑改名：Enter 提交 / Esc 取消（两者在 IME 合成期都让位给输入法，避免拼音半成品落盘） */
function handleNovelNameEnter(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  void commitNameEdit()
}
function handleNovelNameEscape(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  cancelNameEdit()
}
/** 文件标签按路径查找（排除视觉标签：diff/图片/档案标签均无文本缓冲，
 *  路径的编辑语义仅属文件标签；单源谓词 isVisualKind 在 stores/editor） */
function fileTabForPath(path: string) {
  return editor.tabs.find(item => !isVisualKind(item) && item.path === path)
}
const activeTab = computed(() => editor.tabs.find(tab => tab.id === editor.activeTabId) || null)

/** 活动标签的大图格式种类（.mind/.tl/.rel）；普通文件与视觉标签为 null。
 *  三种格式各自承载「画布 + 源码」双模式，EditorCanvas 不参与其渲染 */
const activeGraphKind = computed(() => {
  const tab = activeTab.value
  if (!tab || tab.kind) return null
  if (isCharacterGraphFileName(tab.path)) return 'characterGraph'
  return isOutlineGraphFormat(tab.path) ? outlineFormatOf(tab.path) : null
})
/** 活动标签是否剧本正文（.script）：右侧场次导航与剧本快捷块入口共用 */
const activeScriptTab = computed(() => {
  const tab = activeTab.value
  if (!tab || tab.kind) return false
  return isScriptPath(tab.path)
})
/** 剧本场次导航的 1 基活动行：currentVisibleLine 与大纲 heading.line 同为 0 基 */
const activeScriptLine = computed(() => activeOutlineLine.value + 1)
function handleScriptScroll(line: number): void {
  if (!Number.isFinite(line) || line < 1) return
  editorCanvasRef.value?.scrollToLine(line)
}
/** 结构模式下侧栏场次点击：定位场景卡片，不触碰隐藏的源码编辑器 */
function handleScriptSceneFocus(index: number): void {
  scriptBlockEditorRef.value?.focusScene(index)
}
function handleScriptLineFocus(line: number): void {
  scriptBlockEditorRef.value?.focusLine(line)
}
function handleScriptInsert(text: string): void {
  if (!text) return
  if (structureMode.value) {
    scriptBlockEditorRef.value?.appendScene()
    return
  }
  editorCanvasRef.value?.insertText(text)
}

/** 同作品剧本集（分集导航）：tree 中的 .script 按集号自然序，过滤非集号文件 */
const scriptEpisodes = computed(() => {
  const items: Array<{ path: string; label: string; number: number | null }> = []
  const visit = (nodes: FileTreeNodeData[]) => {
    for (const node of nodes) {
      if (node.type === 'file' && isScriptPath(node.path)) {
        items.push({
          path: node.path,
          label: parseScriptUnitTitle(node.name) || node.name,
          number: parseScriptUnitNumber(node.name),
        })
      }
      if (node.children) visit(node.children)
    }
  }
  visit(editor.fileTree)
  return items.sort((a, b) => (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER))
})

async function openScriptEpisode(path: string): Promise<void> {
  const node = findFileNode(editor.fileTree, item => item.path === path)
  if (node) await selectNode(node)
}

// ── 剧本编辑器视图状态（小说 / 剧本项目类型创建后固化，不再提供项目内切换形态）──
const SCRIPT_EDITOR_MODE_STORAGE_PREFIX = 'inkmind.scriptEditorMode.'
const scriptEditorMode = ref<'source' | 'structure'>('structure')
const scriptStructureSceneIndex = ref<number | null>(null)
const scriptEditorModeKey = computed(() => `${SCRIPT_EDITOR_MODE_STORAGE_PREFIX}${novelId.value}`)
const structureMode = computed(() => activeScriptTab.value && scriptEditorMode.value === 'structure')

function readScriptEditorMode(): 'source' | 'structure' {
  try {
    const value = localStorage.getItem(scriptEditorModeKey.value)
    return value === 'source' || value === 'structure' ? value : 'structure'
  } catch {
    return 'structure'
  }
}

function setScriptEditorMode(mode: 'source' | 'structure'): void {
  scriptEditorMode.value = mode
  scriptStructureSceneIndex.value = null
  try {
    localStorage.setItem(scriptEditorModeKey.value, mode)
  } catch {
    // localStorage 不可用：本次会话内仍生效
  }
}

watch(novelId, () => { scriptEditorMode.value = readScriptEditorMode() }, { immediate: true })
const scriptPreviewOpen = ref(false)
const scriptPreviewHtml = computed(() => {
  const tab = activeTab.value
  if (!tab || !activeScriptTab.value) return ''
  const doc = parseScript(activeContent.value, { fileName: tab.name })
  return scriptToHtml(doc, { title: doc.header.title })
})
function findFileNode(nodes: FileTreeNodeData[], predicate: (node: FileTreeNodeData) => boolean): FileTreeNodeData | null {
  for (const node of nodes) {
    if (node.type === 'file' && predicate(node)) return node
    if (node.children) {
      const found = findFileNode(node.children, predicate)
      if (found) return found
    }
  }
  return null
}

async function handleScriptExport(format: 'txt' | 'html' | 'pdf'): Promise<void> {
  const tab = activeTab.value
  if (!tab) return
  try {
    // 导出主进程读磁盘：脏缓冲先落盘，避免作者刚改完就导出拿到旧版本
    if (activeState.value?.saveState === 'dirty' || activeState.value?.saveState === 'saving') {
      const saved = await writeTab(tab.id, tab.path)
      if (!saved) {
        message.error('剧本保存失败，已取消导出')
        return
      }
    }
    const result = await window.inkmind.editor.exportScript({ path: tab.path, format })
    if (result.canceled) return
    message.success(`已导出到：${result.path}`)
  } catch (error) {
    message.error(describeThrown(error, '导出剧本失败'))
  }
}

/** 全剧导出：主进程枚举 剧本/ 全部集并合并为一个文件；先把所有脏剧本缓冲落盘，任一失败即取消 */
async function handleScriptExportAll(format: 'txt' | 'html' | 'pdf'): Promise<void> {
  closeContextMenu()
  try {
    const pending = editor.tabs.filter(tab => isScriptPath(tab.path)
      && ['dirty', 'saving'].includes(editor.editorContents[tab.id]?.saveState ?? 'clean'))
    for (const tab of pending) {
      const saved = await writeTab(tab.id, tab.path)
      if (!saved) {
        message.error('剧本保存失败，已取消导出')
        return
      }
    }
    const result = await window.inkmind.editor.exportScript({ all: true, format })
    if (result.canceled) return
    message.success(`已导出 ${result.episodeCount} 集到：${result.path}`)
  } catch (error) {
    message.error(describeThrown(error, '导出全剧失败'))
  }
}

// 切换标签时清理剧本视图辅助状态（项目类型固定，不存在跨类型切换）
watch(() => activeTab.value?.path, () => {
  scriptStructureSceneIndex.value = null
  scriptPreviewOpen.value = false
})
/** 当前挂载的画布编辑器（导图/时间轴/关系图）：Ctrl+S 与命令面板保存统一交给它自己的落盘车道 */
const visualEditor = ref<{ saveActive?: () => void | Promise<void> } | null>(null)
/** 章号索引（章纲/正文下 `NNNN-标题` 契约文件）：时间轴章号徽标悬停/跳转与引用自动带出标题的真源 */
const outlineChapterIndex = computed(() => buildChapterIndex(editor.fileTree))
const activeState = computed(() => activeTab.value ? editor.editorContents[activeTab.value.id] : null)
// diff 审阅标签激活期隐藏悬浮窗：审阅面板头部操作按钮（采用/放弃）位于编辑区右上，
// 浮窗覆盖层会常态遮挡造成点击死锁；open 状态保留在 store，切回文件标签即恢复
const diffReviewActive = computed(() => activeTab.value?.kind === 'diff')
// 浮窗实际可见性单一来源：顶栏按钮 active 态与 FloatingAssistant 的 :open 共用本 computed，
// 消除「按钮高亮但浮窗被 diff 审阅/工作流抽屉遮挡」的状态脱节（点击看似无反馈）
const floatingVisible = computed(() => floating.open && !diffReviewActive.value && !workflow.panelOpen)
// 浮窗的「开始一次新的使用」（清空上一轮对话与状态展示）由 store 收敛到 openDock/toggleDock/
// runSelectionAction 三个入口，本层不再持有 open 沿的 watch——开窗与清空必须同拍完成，
// 拆成两处会让「开窗后再发送」的顺序依赖 Vue 的 watch 调度（延后到微任务），
// 清空落在发送之后会轮换会话键，在途请求被判「会话已轮换」而中止、用户气泡也被抹掉。
// 浮窗被遮挡时的原因说明（按钮 title 追加，让用户知道去哪恢复显示）
const floatingSuppressedReason = computed(() => {
  if (!floating.open) return ''
  if (diffReviewActive.value) return '差异审阅标签激活期间暂隐，切回文件标签即恢复'
  if (workflow.panelOpen) return '工作流画布打开期间暂隐，关闭画布即恢复'
  return ''
})

/** 浮窗开关统一入口：被遮挡时不盲目翻转隐藏的 open 状态（旧行为会让按钮先「熄灭」、
 *  再点一次才恢复，用户看不到任何窗口变化）。改为给一句可执行的中文提示。 */
function handleFloatingToggle(): void {
  if (floating.open && !floatingVisible.value) {
    message.warning(floatingSuppressedReason.value || '写作助手暂时不可见')
    return
  }
  floating.toggleDock()
}
const activeContent = computed(() => activeState.value?.content || '')
// 行数统计共享 activeContent 的单次 split；标题扫描单一来源在 utils/markdown 的
// collectHeadingLines（renderMarkdown 同口径：代码围栏与表格收编一致，大纲点击定位与预览序号恒一致）
const activeLines = computed(() => activeContent.value.split('\n'))
// 复用同一份行数组：逐键扫描标题不再做第二次全文 split（长总纲/设定稿的键入热路径）
const outlineHeadings = computed(() => collectHeadingLines(activeContent.value, activeLines.value))
// EditorCanvas 以 defineExpose 暴露 currentVisibleLine（ref）：expose 代理经 proxyRefs
// 解包且读取可被依赖追踪，滚动更新时本 computed 会重算，大纲高亮保持响应式
const activeOutlineLine = computed(() => editorCanvasRef.value?.currentVisibleLine ?? -1)
const wordCount = computed(() => countWords(activeContent.value))
const lineCount = computed(() => activeContent.value ? activeLines.value.length : 0)

/** 正在从磁盘装载的新标签路径：装载完成前编辑区只读，避免「先开空缓冲再读盘」窗口里
 *  用户键入的内容被读盘结果整体覆盖（丢失键入且缓冲区被标成 clean）。 */
const openingPaths = reactive(new Set<string>())
const activeFileLocked = computed(() => activeTab.value
  ? status.isLocked(activeTab.value.path) || openingPaths.has(activeTab.value.path)
  : false)
/** 正文目录：小说 正文/（.txt），剧本 剧本/（.script） */
const bodyDir = computed(() => (isScreenplayProject.value ? SCREENPLAY_BODY_DIR : MAIN_TEXT_DIR))
const bodyWordsTitle = computed(() => `仅统计「${bodyDir.value}」目录下文件的字数`)
const totalBodyWords = computed(() => {
  // 需要读取节点 wordCount 字段（utils/tree 的路径收集助手不承载）：保留组件内遍历
  let total = 0
  const prefix = `${bodyDir.value}/`
  const visit = (nodes: FileTreeNodeData[]) => {
    for (const node of nodes) {
      if (node.type === 'file' && node.path.startsWith(prefix) && typeof node.wordCount === 'number') total += node.wordCount
      if (node.children) visit(node.children)
    }
  }
  visit(editor.fileTree)
  return total
})

const navSections = computed(() => {
  // 快捷导航只列真实存在的顶层目录（IDEA 式：树反映磁盘实况，用户删掉的目录不再留空入口）
  const present = new Set(editor.fileTree.filter(n => n.type === 'directory').map(n => n.path))
  const sections = isScreenplayProject.value
    ? [
        { path: DESIGN_DIR, label: '设计', icon: Palette },
        { path: MAIN_OUTLINE_DIR, label: '总纲', icon: MapIcon },
        { path: SCREENPLAY_OUTLINE_DIR, label: '集纲', icon: Sitemap },
        { path: SCREENPLAY_BODY_DIR, label: '剧本', icon: Feather },
        { path: FORESHADOW_DIR, label: '伏笔', icon: Stack },
        { path: MATERIAL_DIR, label: '资料', icon: Archive },
      ]
    : [
        { path: DESIGN_DIR, label: '设计', icon: Palette },
        { path: MAIN_OUTLINE_DIR, label: '总纲', icon: MapIcon },
        { path: VOLUME_OUTLINE_DIR, label: '卷纲', icon: Stack },
        { path: CHAPTER_OUTLINE_DIR, label: '章纲', icon: Sitemap },
        { path: MAIN_TEXT_DIR, label: '正文', icon: Feather },
        { path: MATERIAL_DIR, label: '资料', icon: Archive },
      ]
  return sections.filter(section => present.has(section.path))
})

// 文件树右键菜单视口钳制的预估尺寸真源在 defaults/constants.json editor 段（useContextMenu 钳制同源消费），本地不再双写
/**
 * 重命名菜单门控：合成根节点（右键树空白区的 '.'）无磁盘实体不可重命名；
 * 其余节点一律开放（IDEA 式自由树，主进程 renameEntry 仍守 .inkmind 配置路径）
 */
const canRenameEntry = computed(() => {
  const node = contextMenuState.value.node
  return Boolean(node && !node.virtual)
})
// 视口钳制单一来源在 useContextMenu.open：宿主直接输出已钳制坐标，不再二次钳制
const contextMenuStyle = computed(() => ({
  left: `${contextMenuState.value.x}px`,
  top: `${contextMenuState.value.y}px`,
}))

const saveTimers = useSaveTimers()
let treeReloadTimer: number | undefined
// 字数基线按标签记录（tabId → 上次计数）：仅记激活标签时，后台标签被 AI 改写后程序化回读，
// 切回该标签会把正 delta 误计入「今日码字」（程序化读盘不得计入）
const wordCountBaselines = new Map<string, number>()

/** 程序化读盘/回读后同步重置对应标签的字数基线：磁盘全文载入不得计入"今日码字"（只统计用户编辑增量） */
function syncWordCountBaseline(path: string, content: string) {
  const tab = fileTabForPath(path)
  if (tab) wordCountBaselines.set(tab.id, countWords(content))
}


watch([wordCount, () => activeTab.value?.id], ([currentCount, tabId]) => {
  if (tabId === undefined) return
  // 视觉标签（diff/图片/档案）无用户键入（文本编辑器未挂载，字数恒 0）：基线以标签 id 为键，切回文件标签时不产生正 delta 误计
  const currentTab = activeTab.value
  const tabPath = currentTab && isVisualKind(currentTab) ? undefined : currentTab?.path
  const baseline = wordCountBaselines.get(tabId)
  if (baseline === undefined) {
    wordCountBaselines.set(tabId, currentCount)
    return
  }
  if (tabPath?.startsWith(`${bodyDir.value}/`)) {
    const delta = currentCount - baseline
    if (delta > 0 && delta < C().limits.dailyWordDeltaMax) writing.incrementDailyWords(delta)
  }
  wordCountBaselines.set(tabId, currentCount)
})

// 浮窗助手绑定：永远跟随当前打开的文件（选区分发已并入上方单一 watch）。
// diff 审阅标签（版本对比）无可写编辑面且对比目标可能尚未落盘：跳过重绑，
// 保持最后一个文件标签的绑定，避免改写指令发往审阅中文件
watch(activeTab, tab => {
  // 视觉标签（diff 对比面自持草稿、图片只读、档案双模自持保存链）无可写文本编辑面：
  // 跳过重绑，保持上一个文件标签的绑定，避免改写指令发往无文本编辑面的标签
  if (tab && isVisualKind(tab)) return
  void floating.bindToTab(tab?.path ?? null)
})


// ── Tab action handlers (from FileTabs via EditorCanvas) ──
function handleTabReorder(fromId: string, toId: string) {
  editor.reorderTabs(fromId, toId)
}

function handleTabPin(tabId: string) {
  editor.toggleTabPin(tabId)
  message.info(editor.isPinned(tabId) ? '已固定标签页' : '已取消固定')
}

async function handleTabCopyPath(tabId: string) {
  const tab = editor.tabs.find(t => t.id === tabId)
  if (!tab) return
  if (await copyTextToClipboard(tab.path) === 'ok') message.success(C().uiMessages.pathCopied)
  else message.error(C().uiMessages.pathCopyFailed)
}

function handleTabRevealInTree(tabId: string) {
  // 全部生产者（FileTabs/EditorCanvas 右键菜单）恒发 tabId，单一语义按 id 命中
  const tab = editor.tabs.find(t => t.id === tabId)
  if (!tab) {
    message.warning(C().uiMessages.editorTabNotFoundLocate)
    return
  }
  revealPathInTree(tab.path)
}

/**
 * 在侧栏树中定位路径：展开全部祖先目录、选中并滚动到目标节点。
 *
 * forceSidebar 只在「用户主动从外部跳到某个路径」时为真（revealPathInTree 入口）：
 * 那种跳转本就是为了看那个节点，侧栏收起就顺手顶开。
 * 标签切换侧（syncTreeSelectionTo）传 false —— 用户此刻正盯着编辑区，切个标签顺手把侧栏
 * 顶开是干扰；选中态照常写入，侧栏展开后即见正确高亮。
 */
function revealPathInTree(path: string, forceSidebar = true) {
  // 树过滤生效时目标可能根本不在 DOM 里（渲染源是过滤视图）：先按文件名判定可见性，
  // 不可见就清空过滤词——否则「在文件树中定位」/搜索跳转只写选中态、滚动查询静默落空
  if (treeSearch.query.value.trim() && !(path.split('/').pop() ?? '').toLowerCase().includes(treeSearch.query.value.trim().toLowerCase())) {
    treeSearch.clear()
  }
  const segments = path.split('/')
  for (let depth = 1; depth < segments.length; depth++) {
    const ancestor = findTreeNode(segments.slice(0, depth).join('/'), editor.fileTree)
    if (ancestor?.type === 'directory') ancestor.expanded = true
  }
  editor.selectedPath = path
  if (forceSidebar) sidebarOpen.value = true
  void nextTick(() => {
    document.querySelector(`.sidebar-tree [data-tree-path="${CSS.escape(path)}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  })
}

/** 树选中同步到目标路径（标签切换侧调用）：与 revealPathInTree 同款，不强制展开侧栏 */
function syncTreeSelectionTo(path: string) {
  revealPathInTree(path, false)
}

function handleEditorFind() {
  // 右键菜单「查找替换」：展开替换行（IDEA Ctrl+R 语义）
  if (!editorCanvasRef.value?.openSearch(true)) message.info(C().uiMessages.editorFindUnavailableInView)
}

// ── IDEA Find in Files（Ctrl+Shift+F / R）编排 ──

/** 打开全局搜索面板：编辑器有选中文本时预填 query（IDEA 行为）。
 *  面板为懒挂载（stickyMounted.globalSearch）：首次打开置门拉取 chunk，
 *  open 请求经 pendingGlobalSearch 挂起中转（见下方 watch），后续打开直调实例 */
function openGlobalSearch(mode: 'find' | 'replace') {
  const prefill = selection.value?.text || undefined
  if (globalSearchPanelRef.value) {
    globalSearchPanelRef.value.open(mode, prefill)
    return
  }
  stickyMounted.globalSearch = true
  pendingGlobalSearch = { mode, prefill }
}

/** 搜索预览请求序号：快速连点命中时只有最后一次允许定位。
 *  ensureTabForPath 先激活标签再异步读盘，慢的旧请求回来后会把旧文件偏移选中到新文件上。 */
let searchPreviewSeq = 0

/** 单击命中：编辑器内预览（开标签 + 按文件偏移选中命中区间），面板保持打开；返回是否成功定位 */
async function handleSearchPreview(payload: { path: string; match: SearchMatch }): Promise<boolean> {
  const seq = ++searchPreviewSeq
  try {
    const opened = await ensureTabForPath(payload.path)
    if (seq !== searchPreviewSeq) return false
    if (!opened) {
      message.warning(`文件「${payload.path}」保存失败，已取消打开`)
      return false
    }
  } catch (error) {
    if (seq !== searchPreviewSeq) return false
    message.error(`打开文件失败：${describeThrown(error)}`)
    return false
  }
  // 命中偏移针对源码：剧本结构模式与 Markdown 预览态都先切到源码/编辑视图
  if (activeScriptTab.value && scriptEditorMode.value === 'structure') setScriptEditorMode('source')
  markdownViewMode.value = 'edit'
  await nextTick()
  // 等待期间可能有更新的预览或用户手动切标签：只在目标仍是当前活动标签时定位
  if (seq !== searchPreviewSeq || activeTab.value?.path !== payload.path) return false
  editorCanvasRef.value?.revealMatchRange(payload.match.from, payload.match.to)
  return true
}

/** Enter/双击命中：跳转并关闭面板（IDEA 同）；revealPathInTree 展开祖先目录并滚动定位，选中态同步 */
async function handleSearchJump(payload: { path: string; match: SearchMatch }) {
  if (await handleSearchPreview(payload)) revealPathInTree(payload.path)
}

/** 面板关闭（Esc/✕/跳转）：焦点归还编辑区。
 *  面板是普通浮层（非 naive 模态），没有焦点还原；不归还时焦点落在 body，用户接着打字全部丢失 */
function handleGlobalSearchClosed(): void {
  if (structureMode.value) return
  void nextTick(() => { editorCanvasRef.value?.focusEditor() })
}

/**
 * 全局替换执行编排（互斥前提：遮罩期间用户无法输入编辑器、不会触发 AI 写盘动作）：
 * 1. 剔除 AI 流式中（masked）的文件并提示；2. flush 勾选文件的 dirty 标签（防替换落盘被防抖旧内容覆盖）；
 * 3. 阻塞遮罩 → IPC；4. replaced 文件 newContent 直接写回已打开标签（不二次读盘）；5. 逐文件结果报告。
 */
async function handleGlobalReplace(payload: { input: ReplaceInFilesInput }) {
  const panel = globalSearchPanelRef.value
  // 与 AI 任务互斥：流式期间直写任务会落盘，全局替换与 AI 写入会互相覆盖；
  // 遮罩降级后以全局运行态为互斥真源，引导用户等待完成或中止
  if (aiMode.isBusy || writing.isBatchRunning) {
    message.warning(C().uiMessages.aiMutexGlobalReplace)
    // 面板 emit execute-replace 时已置 replacing=true，互斥早退没有 IPC 往返就不会有
    // markResults 回执，替换按钮将因 replacing 永久禁用——先复位再返回
    panel?.markResults([])
    return
  }
  const paths = payload.input.paths
  if (paths.length === 0) {
    panel?.markResults([])
    return
  }
  // 记下遮罩前的焦点：遮罩 tabindex=-1 只为承接程序焦点，移除后不归还会把焦点丢到 body，
  // 用户接着打字全部丢失（与 CM6 搜索面板「关闭后 view.focus()」同口径）
  const focusBeforeReplace = document.activeElement instanceof HTMLElement ? document.activeElement : null
  /** 替换后的重搜会在面板内重渲染结果，可能把刚归还焦点的按钮移除；
   *  等它收口后再兜底检查一次，确保焦点不留在 body */
  let panelRefresh: Promise<void> | null = null
  try {
    // 遮罩先行：flush 循环逐个 await writeTab 期间编辑器若仍可输入，键入内容与替换完成后的
    // setTabContent 覆盖竞争（静默丢键入，防抖保存还可能以旧缓冲覆盖替换结果）
    replaceOverlay.value = true
    await nextTick()
    replaceOverlayRef.value?.focus()
    // 2. flush dirty 标签：先取消在途防抖再同步落盘，保证磁盘 = 编辑器缓冲；
    // 落盘失败的文件剔除出替换集合（替换基于磁盘旧内容执行，缓冲与磁盘不一致时
    // 后续标签回写会以磁盘替换结果覆盖未落盘的用户修改）并计入 skipped 报告
    const flushFailed = new Set<string>()
    const skipped: Array<{ path: string; reason: string }> = []
    replaceReportTruncatedNote.value = ''
    for (const path of paths) {
      // 锁定文件剔除：writeFile 对锁定文件必抛错，flush 会弹误导性「自动保存失败」toast
      // （替换本身在 main 侧同样拒绝锁定文件，此处提前剔除并给出准确原因）
      if (status.isLocked(path)) {
        skipped.push({ path, reason: '文件已锁定' })
        flushFailed.add(path)
        continue
      }
      const tab = fileTabForPath(path)
      if (!tab) continue
      const state = editor.editorContents[tab.id]?.saveState
      // saving = 已有一次 writeFile IPC 在途：并发第二次写同一文件落盘顺序无保障，
      // 旧内容后落盘会使替换基于过期磁盘内容执行、静默覆盖用户最新修改。
      // 与 handleFileMove/handleRenameEntry 的拦截口径一致：剔除并给出准确原因
      if (state === 'saving') {
        skipped.push({ path, reason: '文件正在保存，已跳过替换' })
        flushFailed.add(path)
        continue
      }
      if (state === 'dirty') {
        saveTimers.cancelPending(tab.id)
        if (!await writeTab(tab.id, tab.path)) {
          flushFailed.add(path)
          skipped.push({ path, reason: '未保存内容落盘失败，已跳过替换' })
        }
      }
    }
    const replacePaths = paths.filter(path => !flushFailed.has(path))
    if (replacePaths.length === 0) {
      if (skipped.length > 0) {
        replaceReportSummary.value = '替换未执行：勾选文件均被锁定或落盘失败'
        replaceReportSkipped.value = skipped
        replaceReportVisible.value = true
      }
      panel?.markResults([])
      return
    }
    // 3. 替换 IPC（遮罩已在 try 开头升起）
    const response = await window.inkmind.editor.replaceInFiles({ ...payload.input, paths: replacePaths })
    // 4. replaced 文件同步已打开标签（newContent 直接写回，置 clean）
    let replacedFiles = 0
    let replacedMatches = 0
    let truncatedFiles = 0
    for (const item of response.results) {
      if (item.status === 'replaced') {
        replacedFiles++
        replacedMatches += item.replacements ?? 0
        if (item.truncated === true) truncatedFiles++
        // 缓冲键取 tab.id（按路径查找显式化防漂移）
        const targetTab = fileTabForPath(item.path)
        if (item.newContent !== undefined && targetTab) {
          editor.setTabContent(targetTab.id, item.newContent, false)
          // 落盘结果即新的磁盘事实：不更新 CAS 基准会把下一次自动保存判成「外部改动」
          editor.setTabDiskContent(targetTab.id, item.newContent)
          syncWordCountBaseline(item.path, item.newContent)
        }
      } else {
        skipped.push({ path: item.path, reason: item.reason ?? '未知原因' })
      }
    }
    // 5. 结果报告
    replaceReportSummary.value = `替换完成：${replacedFiles} 个文件 ${replacedMatches} 处`
    replaceReportSkipped.value = skipped
    // 截断透出：单文件命中数达收集上限时仅替换展示范围内命中，其余保留原样——追加提示并强制弹窗（toast 易被忽略）
    replaceReportTruncatedNote.value = truncatedFiles > 0
      ? replacePlaceholder(C().editor.ui.replaceTruncatedNote, '{count}', String(truncatedFiles))
      : ''
    if (skipped.length > 0 || truncatedFiles > 0) {
      replaceReportVisible.value = true
    } else {
      message.success(replaceReportSummary.value)
    }
    const refreshed: unknown = panel?.markResults(response.results)
    panelRefresh = refreshed instanceof Promise ? refreshed : null
  } catch (error) {
    message.error(`替换失败：${describeThrown(error)}`)
    panel?.markResults([])
  } finally {
    replaceOverlay.value = false
    await nextTick()
    if (focusBeforeReplace && focusBeforeReplace.isConnected && focusBeforeReplace !== document.body) {
      focusBeforeReplace.focus()
    } else {
      editorCanvasRef.value?.focusEditor()
    }
    if (panelRefresh) await panelRefresh
    if (document.activeElement === null || document.activeElement === document.body) {
      editorCanvasRef.value?.focusEditor()
    }
  }
}

async function refreshTree(): Promise<boolean> {
  const ok = await editor.loadFileTree(true)
  if (ok) {
    status.hydrateFromTree(editor.fileTree)
    await reconcileOpenTabsWithTree()
  }
  return ok
}

/** 时间线「查看当前版本」为已删除文件打开的空缓冲标签：文件尚不存在但在树中也应保留，直到保存重建/用户关闭 */
const detachedPaths = new Set<string>()

function collectTreeFilePaths(nodes: FileTreeNodeData[], target: Set<string>): void {
  for (const node of nodes) {
    if (node.type === 'file') target.add(node.path)
    else if (node.children) collectTreeFilePaths(node.children, target)
  }
}

/** 关闭在当前文件树中已不存在的普通文件/图片标签（版本对比标签保留）。
 *  路径不存在的脏标签同样关闭：待执行防抖保存已取消，不会把旧路径重新写回来。 */
async function reconcileOpenTabsWithTree(): Promise<void> {
  const aliveFiles = new Set<string>()
  collectTreeFilePaths(editor.fileTree, aliveFiles)
  for (const path of [...detachedPaths]) {
    if (aliveFiles.has(path)) detachedPaths.delete(path)
  }
  const missing = editor.tabs.filter(tab => (
    tab.kind !== 'diff'
    && tab.id === tab.path
    && !aliveFiles.has(tab.path)
    && !isRemappingPath(tab.path)
    && !detachedPaths.has(tab.path)
  ))
  if (missing.length === 0) return
  let closedActive = ''
  let closedDirty = 0
  for (const tab of missing) {
    if (!editor.tabs.some(item => item.id === tab.id)) continue
    const state = editor.editorContents[tab.id]?.saveState ?? 'clean'
    if (state === 'saving') {
      // 在途保存结束后再判断：保存成功即为已保存态，不应误报丢弃未保存修改
      const chain = tabWriteChains.get(tab.id)
      void (chain ?? Promise.resolve(false)).catch(() => false).then(() => {
        if (!editor.tabs.some(item => item.id === tab.id)) return
        const finalState = editor.editorContents[tab.id]?.saveState ?? 'clean'
        closeStaleTab(tab.id, tab.path, finalState === 'dirty')
        void reconcileOpenTabsWithTree()
      })
      continue
    }
    // 树读取瞬态跳过目录时文件仍在磁盘：先确认缺失再关闭，避免误关未保存标签
    if (tab.kind !== 'image') {
      try {
        await window.inkmind.editor.readFile(tab.path)
        continue
      } catch (error) {
        if (!isMissingFileError(error)) continue
      }
      if (!editor.tabs.some(item => item.id === tab.id)) continue
    }
    if (tab.id === editor.activeTabId) closedActive = tab.name
    if (state === 'dirty') closedDirty += 1
    closeStaleTab(tab.id, tab.path, state === 'dirty')
  }
  const label = closedActive || (closedDirty > 0 ? `${closedDirty} 个未保存文件` : '')
  if (label) message.info(`原路径已不存在，已自动关闭：${label}`)
}

function closeStaleTab(tabId: string, tabPath: string, hadDirty: boolean): void {
  if (!editor.tabs.some(item => item.id === tabId)) return
  saveTimers.clear(tabId)
  saveTimers.cancelPending(tabId)
  fileChangeReadSequences.delete(tabId)
  diskDivergencePaths.delete(tabPath)
  clearSelfWrite(tabPath)
  detachedPaths.delete(tabPath)
  editor.closeTab(tabId)
  if (hadDirty) message.warning(`文件「${tabPath}」原路径已不存在，未保存的标签修改已随标签关闭丢弃`)
}

const treeRefreshing = ref(false)
/** 侧栏底部刷新按钮的显式入口：期间图标旋转 + 失败提示一次。
 * store 静默刷新失败保留旧树（loadFileTree 返回 false），此处据返回值给一次可见反馈 */
async function refreshTreeFromFooter() {
  if (treeRefreshing.value) return
  treeRefreshing.value = true
  try {
    if (!(await refreshTree())) message.error(editor.fileTreeError || '文件树刷新失败')
  } finally {
    treeRefreshing.value = false
  }
}

function scheduleTreeRefresh() {
  window.clearTimeout(treeReloadTimer)
  treeReloadTimer = window.setTimeout(() => { void refreshTree() }, C().editor.treeRefreshDebounceMs)
}

function showNovelList() {
  // 窗口切换 IPC 失败必须可感知：裸 void 的未处理拒绝只进日志，顶栏按钮点击静默无响应
  window.inkmind.workspace.showList().catch(() => message.error(C().uiMessages.showListFailed))
}


function openSettings() {
  window.inkmind.workspace.showSettings().catch(() => message.error(C().uiMessages.showSettingsFailed))
}

/** 版本时间线「查看当前版本」：磁盘文件已被删除时不再报错——按空内容打开
 *  （版本记录仍在、当前磁盘内容为空，与恢复预览「当前磁盘内容」为空的既有口径一致）；
 *  其余读盘失败（权限/占用等）仍走可见提示（ensureTabForPath 已回滚新开标签） */
async function handleViewCurrent(path: string) {
  try {
    const opened = await ensureTabForPath(path, { missingAsEmpty: true })
    if (!opened) message.warning(`文件「${path}」保存失败，已取消打开`)
  } catch (error) {
    message.error(`打开文件失败：${describeThrown(error)}`)
  }
}

/** 显式刷新（重试按钮/初始化）：展示加载态 */
async function refreshTreeExplicit() {
  if (await editor.loadFileTree()) {
    status.hydrateFromTree(editor.fileTree)
    await reconcileOpenTabsWithTree()
  }
}

/** 整书导出为单个 txt：章节枚举、正文装配与保存对话框都在主进程；取消静默，成功/失败均给离散提示 */
async function handleExportBook() {
  closeContextMenu()
  try {
    const result = await window.inkmind.editor.exportBook()
    if (result.canceled) return
    // 导出路径是用户选择的文件系统路径：占位符替换单源 replacePlaceholder
    message.success(replacePlaceholder(bookExportUI.successToast, '{path}', result.path), { duration: C().uiMessages.toastDurationMs })
  } catch (error) {
    message.error(describeThrown(error, bookExportUI.failedToast), { duration: C().uiMessages.toastDurationMs })
  }
}

/** 打开批量生成对话框：收集章纲目录下的章节文件作为目标 */
function openBatchGenerate() {
  closeContextMenu()
  const collect = (nodes: FileTreeNodeData[]): FileTreeNodeData[] => {
    const files: FileTreeNodeData[] = []
    for (const node of nodes) {
      if (node.type === 'file') files.push(node)
      if (node.children) files.push(...collect(node.children))
    }
    return files
  }
  const outlineRoot = editor.fileTree.find(node => node.path === CHAPTER_OUTLINE_DIR)
  const files = outlineRoot ? collect(outlineRoot.children ?? []) : []
  writing.batchTargets = files.map(f => ({ path: f.path, description: f.name, checked: true }))
  writing.batchError = null
  writing.batchDialogOpen = true
}
/** 编辑器右键入口：对当前打开的文件发起文章重写（代理按文件类型由目录映射解析） */
function handleArticleRewrite() {
  const tab = activeTab.value
  if (!tab) {
    message.warning(C().uiMessages.rewriteRequiresOpenArticle)
    return
  }
  // 菜单项 v-if="isBodyFile && !isLocked"（EditorCanvas 上下文菜单的「文章重写…」按钮）已排除锁定文件，isLocked 与本处 status.isLocked(tab.path) 同源（:is-locked="activeFileLocked"），锁定态无入口
  writing.resetRewriteOptions()
  writing.rewriteDialogOpen = true
}

/** 文件树右键入口：先打开目标正文文件，再弹出文章重写设置（代理按目录映射解析） */
function openArticleRewrite() {
  const node = contextMenuState.value.node
  if (!isBodyFileNode(node)) return
  if (status.isLocked(node.path)) {
    message.warning(C().uiMessages.fileLockedEditRefused)
    return
  }
  closeContextMenu()
  void selectNode(node).then(() => {
    // selectNode 打开失败时内部 catch + toast 后照常 resolve，activeTab 已回退到相邻标签；
    // 校验目标文件确已成为活动标签，避免重写对话框锁定到另一个文件（错误原因 toast 已给出）
    if (activeTab.value?.path !== node.path) return
    writing.resetRewriteOptions()
    writing.rewriteDialogOpen = true
  })
}

/** 文章重写入口仅对正文章节文件可见 */
function isBodyFileNode(node: FileTreeNodeData | null | undefined): node is FileTreeNodeData {
  return Boolean(node && node.type === 'file' && node.path.startsWith(`${MAIN_TEXT_DIR}/`))
}

function isSectionActive(path: string) {
  return editor.selectedPath === path || editor.selectedPath?.startsWith(`${path}/`)
}

function revealSection(path: string) {
  const root = editor.fileTree.find(node => node.path === path)
  if (root?.type === 'directory') root.expanded = true
  editor.selectedPath = path
  sidebarOpen.value = true
}

function handleTreeNodeSelect(node: FileTreeNodeData) {
  void selectNode(node)
}

async function handleTreeNodeAiAssist(node: FileTreeNodeData) {
  if (node.type !== 'file') return
  // 树节点"AI 辅助"= 打开文件并唤起浮窗写作助手（按文件自动绑定代理）。
  // 先等待 selectNode 完成（绑定链路 bindToTab 随 activeTab 切换触发）再开浮窗：
  // 不等待则浮窗可能在代理绑定就绪前打开，boundAgent 短暂为空、发送被绑定世代守卫拒绝
  await selectNode(node)
  floating.openDock()
}

async function handleFileMove(sourcePath: string, targetDirPath: string) {
  // 锁定守卫：锁定语义为「禁止修改」，拖拽移动会改写磁盘路径，与其余写入口同口径拦截；
  // 目录整体移动时子树内任一文件锁定亦拒绝（判定源 status store，与 toggleChapterLock 同源）
  if (isPathOrSubtreeLocked(sourcePath)) {
    message.warning(status.isLocked(sourcePath) ? C().uiMessages.entryMoveLocked : C().uiMessages.entryMoveContainsLocked)
    return
  }
  // 在途保存守卫：writeTab 正以旧路径 await 落盘时移动会让旧路径文件被复活且标签卡死 saving（见 hasSavingTabUnder）
  if (hasSavingTabUnder(sourcePath)) {
    message.warning(saveBusyMessage('移动'))
    return
  }
  // 画布编辑器（.mind/.tl/.rel）先收口防抖保存与源码草稿：移动后组件按新键重建，旧路径保存会丢失修改
  if (!(await flushPendingSavesUnder(sourcePath))) {
    message.warning('文件保存失败，已取消移动')
    return
  }
  // 移动前取目录标记：移动成功后树会刷新，旧路径将无法再定位（remapTabPath 需显式 isDirectory）
  const isDirectory = findTreeNode(sourcePath, editor.fileTree)?.type === 'directory'
  // 暂停子树内的防抖保存：移动 IPC 在途期间触发的写盘会把文件写回旧路径（见 pauseSavesUnder）
  const resumeSaves = pauseSavesUnder(sourcePath)
  remappingPaths.add(sourcePath)
  // 复用 useContextMenu.move：status.syncMove 锁定状态迁移与右键菜单同一套校验；
  // 成功返回新路径（拼接单一来源在 composable 内），失败返回 null（错误提示已就地弹出）
  const nextPath = await moveEntry(sourcePath, targetDirPath)
  if (!nextPath) {
    remappingPaths.delete(sourcePath)
    resumeSaves()
    return
  }
  remapOpenedTab(sourcePath, nextPath, isDirectory)
  remappingPaths.delete(sourcePath)
  remapClipboardEntry(sourcePath, nextPath)
  const entryName = sourcePath.split('/').pop() || sourcePath
  message.success(`已移动"${entryName}"`)
}

/** 重命名/移动成功后迁移已打开标签；防抖窗口内的未保存内容按新路径续存，防止自动保存写回旧路径"复活"文件。
 *  isDirectory 透传 store.remapTabPath：是否目录整体迁移由调用方节点类型决定，store 内不再推断 */
function remapOpenedTab(oldPath: string, newPath: string, isDirectory: boolean) {
  // 目录整体移动时其下所有子标签都会换键（store.remapTabPath）：在途防抖定时器
  // 仍以旧 id 排队，触发时因标签不存在而空转，dirty 内容的排程保存被静默取消——
  // 故先按旧键收集 dirty 状态，换键后对 dirty 标签按新路径重新排程
  const prefix = `${oldPath}/`
  const dirtyOldToNew = new Map<string, string>()
  if (editor.editorContents[oldPath]?.saveState === 'dirty') dirtyOldToNew.set(oldPath, newPath)
  for (const tab of editor.tabs) {
    if (tab.path.startsWith(prefix) && editor.editorContents[tab.id]?.saveState === 'dirty') {
      dirtyOldToNew.set(tab.id, `${newPath}/${tab.path.slice(oldPath.length + 1)}`)
    }
  }
  saveTimers.clearMany(dirtyOldToNew.keys())
  saveTimers.clear(oldPath)
  // 未挂载标签的编辑器会话缓存（撤销栈/滚动位置）随路径换键迁移：旧键随后会被 prune 清掉，
  // 不迁移则切回改名后的文件撤销历史清零
  for (const tab of editor.tabs) {
    const nextId = tab.path === oldPath
      ? newPath
      : isDirectory && tab.path.startsWith(prefix) ? `${newPath}/${tab.path.slice(oldPath.length + 1)}` : null
    if (!nextId || nextId === tab.id) continue
    if (editor.tabs.some(other => other !== tab && other.id === nextId)) continue
    remapEditorSessionState(tab.id, nextId)
  }
  const convertedTextTabs = editor.remapTabPath(oldPath, newPath, isDirectory)
  for (const newId of dirtyOldToNew.values()) {
    if (editor.tabs.some(tab => tab.id === newId)) scheduleTabSave(newId, newId)
  }
  // 图片标签转文本后的磁盘回填（store 只建空占位缓冲）：不回填则该标签对非空文件显示空内容，
  // 键入即以无 CAS 基准写盘覆盖真实内容；裁决与副作用拆分见 utils/converted-tab-refill.ts
  for (const tabId of convertedTextTabs) {
    void refillConvertedTextTab(tabId, {
      readFile: path => window.inkmind.editor.readFile(path),
      tabExists: id => editor.tabs.some(tab => tab.id === id),
      bufferState: id => editor.editorContents[id],
      setBufferClean: (id, content) => editor.setTabContent(id, content, false),
      setDiskBaseline: (id, content) => editor.setTabDiskContent(id, content),
      onBufferFilled: (id, content) => syncWordCountBaseline(id, content),
    })
  }
  // 浮窗绑定跟随当前文件：remapTabPath 原地改的是同一 tab 对象（activeTab 身份不变），
  // 上方 watch(activeTab) 不会触发——不在此显式重绑，浮窗会继续以已不存在的旧路径发改写请求，
  // 目录映射解析也停在旧目录的代理上。
  const active = activeTab.value
  if (active && !isVisualKind(active)) void floating.bindToTab(active.path)
}

/** 目标路径（目录时含其下标签）是否存在在途保存（saveState='saving'）：writeTab 已按旧路径捕获
 *  tabPath 并 await 落盘，此刻执行重命名/移动/删除会让 mkdir+原子写在旧路径复活文件，且换键后的
 *  标签 saveState 滞留 saving（状态栏恒显保存中、关闭被拒）——比照 prepareCloseTabs 的 saving 拦截口径 */
function hasSavingTabUnder(path: string): boolean {
  if (editor.editorContents[path]?.saveState === 'saving') return true
  const prefix = `${path}/`
  return editor.tabs.some(tab => tab.path.startsWith(prefix) && editor.editorContents[tab.id]?.saveState === 'saving')
}

/** 路径变更类操作（重命名/删除/移动/剪切粘贴）的写盘竞态收口：
 *  入口处的 hasSavingTabUnder 只拦「点击那一刻已在保存」的标签；重命名/删除还会 await 用户对话框，
 *  防抖保存（300ms）可能在这段窗口内起跑，把已删除/已改名的旧路径重新写回来。
 *  故在进入异步流程前暂停子树内所有未触发的防抖排程，操作失败/取消时按原路径恢复。
 *  在途 saving 仍由调用方的前置守卫拒绝（暂停无法取消已开始的 IPC）。 */
function pauseSavesUnder(path: string): () => void {
  const prefix = `${path}/`
  const paused: Array<{ id: string; path: string }> = []
  for (const tab of editor.tabs) {
    if (tab.path !== path && !tab.path.startsWith(prefix)) continue
    if (editor.editorContents[tab.id]?.saveState !== 'dirty') continue
    paused.push({ id: tab.id, path: tab.path })
    saveTimers.cancelPending(tab.id)
  }
  let resumed = false
  return () => {
    if (resumed) return
    resumed = true
    for (const tab of paused) {
      if (!editor.tabs.some(item => item.id === tab.id)) continue
      if (editor.editorContents[tab.id]?.saveState !== 'dirty') continue
      scheduleTabSave(tab.id, tab.path)
    }
  }
}

/** 路径自身或其子树内是否存在锁定文件（status store 键为文件相对路径，目录按子孙前缀判定）：
 *  handleFileMove 拖拽入口的锁定守卫判定——锁定子孙随目录整体迁移同样破坏「禁止修改」承诺 */
function isPathOrSubtreeLocked(path: string): boolean {
  if (status.isLocked(path)) return true
  const prefix = `${path}/`
  return Object.keys(status.entries).some(key => key.startsWith(prefix) && status.isLocked(key))
}

function handleTreeContextMenu(event: MouseEvent, node: FileTreeNodeData) {
  openPathSubmenu(event, node)
}
/** 树空白区右键：以合成根节点（'.' = 工作空间根目录）开菜单。FileTreeNode 的节点级
 *  contextmenu 已 stopPropagation，能到达本处理器的必为节点外空白区。
 *  合成节点带 virtual 标记：重命名/删除/复制条目对其隐藏（无磁盘实体）；
 *  新建/粘贴条目以其为父目录，对齐 IDEA「右键项目根新建」 */
function handleRootContextMenu(event: MouseEvent) {
  openPathSubmenu(event, { type: 'directory', name: '.', path: '.', children: editor.fileTree, virtual: true })
}

/** 剪贴板条目（复制/剪切）：path + 粘贴后是否删除源（剪切语义） */
const clipboardEntry = ref<{ path: string; isCut: boolean } | null>(null)
/** 剪切条目的树内视觉态（IDEA 式变暗）：复制语义不标记，只标记待移动的源 */
const clipboardCutPath = computed(() => (clipboardEntry.value?.isCut ? clipboardEntry.value.path : null))

function clipboardSource(nodeArg?: FileTreeNodeData): FileTreeNodeData | null {
  const node = nodeArg ?? contextMenuState.value.node
  if (!node || node.virtual) return null
  return node
}
/** 系统剪贴板写入序号：连续复制/剪切时绝对路径解析（主进程 IPC）的迟到响应
 *  不得覆盖后一次操作写入的路径 */
let clipboardWriteSeq = 0
/** 系统剪贴板 = 条目的**绝对路径**（粘贴到记事本/终端/文件管理器地址栏即得到可定位的完整路径）；
 *  树内粘贴（菜单或 Ctrl+V）仍走树内台账的复制/移动语义，不读系统剪贴板。
 *  渲染层不持有根目录，绝对路径经主进程按窗口 cwd 解析（resolveAbsPath 带 .inkmind/越界守卫）；
 *  系统剪贴板失败只留痕，树内剪贴板不依赖它（权限受限环境下 Ctrl+V 仍可用） */
function writeEntryAbsPathToSystemClipboard(node: FileTreeNodeData): void {
  if (node.path === '.') return
  const seq = ++clipboardWriteSeq
  window.inkmind.editor.resolveAbsPath({ path: node.path }).then(
    result => {
      if (seq !== clipboardWriteSeq) return
      void navigator.clipboard.writeText(result.absPath).catch(() => {
        console.warn('[EditorLayout] 系统剪贴板写入失败，树内剪贴板不受影响:', node.path)
      })
    },
    error => {
      console.warn('[EditorLayout] 绝对路径解析失败，未写入系统剪贴板:', node.path, error)
    },
  )
}
function handleCopyEntry(nodeArg?: FileTreeNodeData) {
  const node = clipboardSource(nodeArg)
  if (!node) return
  closeContextMenu()
  clipboardEntry.value = { path: node.path, isCut: false }
  writeEntryAbsPathToSystemClipboard(node)
}
function handleCutEntry(nodeArg?: FileTreeNodeData) {
  const node = clipboardSource(nodeArg)
  if (!node) return
  closeContextMenu()
  clipboardEntry.value = { path: node.path, isCut: true }
  writeEntryAbsPathToSystemClipboard(node)
}

/** 重命名/移动成功后以同款前缀重映射迁移树剪贴板条目路径（精确键 + `oldPath/` 子孙键，与
 *  remapOpenedTab / status.migratePath 同口径）：条目只记 path，不迁移则后续粘贴以已不存在的
 *  旧路径调主进程报错，且提示文案指向用户不可见的旧路径 */
function remapClipboardEntry(oldPath: string, newPath: string) {
  const clip = clipboardEntry.value
  if (!clip) return
  if (clip.path === oldPath) clipboardEntry.value = { ...clip, path: newPath }
  else if (clip.path.startsWith(`${oldPath}/`)) clipboardEntry.value = { ...clip, path: newPath + clip.path.slice(oldPath.length) }
}

/** 删除成功后使命中的剪贴板条目失效（条目本身或其祖先目录被删）：残留条目粘贴必以不存在路径报错 */
function invalidateClipboardUnder(removedPath: string) {
  const clip = clipboardEntry.value
  if (!clip) return
  if (clip.path === removedPath || clip.path.startsWith(`${removedPath}/`)) clipboardEntry.value = null
}
function rootNode(): FileTreeNodeData {
  return { type: 'directory', name: '.', path: '.', children: editor.fileTree, virtual: true }
}
/** 粘贴目标：目录本身；文件则其父目录（根级文件父为合成根）。
 *  虚拟根（右键树空白区）同样是合法目标：它就是工作空间根目录，粘贴到根是 IDEA 的既有语义，
 *  不能因为「无磁盘实体」把它判空（那会让菜单里的「粘贴」成为可点但无反应的死入口）。 */
function pasteTargetFor(node: FileTreeNodeData | null): FileTreeNodeData | null {
  if (!node) return null
  if (node.type === 'directory') return node
  const parentPath = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '.'
  if (parentPath === '.') return rootNode()
  return findTreeNode(parentPath, editor.fileTree)
}
async function handlePasteEntry(nodeArg?: FileTreeNodeData) {
  const clip = clipboardEntry.value
  // IDEA 语义：目录即目标；文件节点取其父目录（根级文件父为合成根），
  // 菜单与键盘两路入口共用同一目标解析，杜绝「文件节点上粘贴为死入口」
  const raw = nodeArg ?? contextMenuState.value.node
  const target = raw ? pasteTargetFor(raw) : null
  if (!clip || !target) return
  closeContextMenu()
  // 剪切入自身子树 = 目录移入自身：主进程守卫会报错，此处先给更明确的提示
  if (clip.isCut && (clip.path === target.path || target.path.startsWith(`${clip.path}/`))) {
    message.warning(C().uiMessages.pasteIntoSelfDenied)
    return
  }
  if (hasSavingTabUnder(clip.path)) {
    message.warning(saveBusyMessage('粘贴'))
    return
  }
  if (clip.isCut && !(await flushPendingSavesUnder(clip.path))) {
    message.warning('文件保存失败，已取消移动')
    return
  }
  const isDirectory = clip.isCut ? findTreeNode(clip.path, editor.fileTree)?.type === 'directory' : false
  if (clip.isCut) {
    // 剪切 = 移动：暂停源子树的防抖保存，失败时恢复（成功由 remapOpenedTab 按新路径重排）
    const resumeSaves = pauseSavesUnder(clip.path)
    remappingPaths.add(clip.path)
    const nextPath = await moveEntry(clip.path, target.path)
    if (!nextPath) {
      remappingPaths.delete(clip.path)
      resumeSaves()
      return
    }
    clipboardEntry.value = null
    remapOpenedTab(clip.path, nextPath, isDirectory)
    remappingPaths.delete(clip.path)
    const entryName = clip.path.split('/').pop() || clip.path
    message.success(`已移动"${entryName}"`)
    return
  }
  try {
    const result = await window.inkmind.editor.copyEntry({ srcPath: clip.path, destDirPath: target.path })
    await refreshTree()
    message.success(`已复制到"${result.finalPath}"`)
  } catch (error) {
    message.error(`复制失败：${describeThrown(error)}`)
  }
}
/** 外部文件/文件夹导入（IDEA 式拖入/粘贴到左侧树）：路径从 Electron File 对象取真实磁盘路径，
 *  复制、同名副本、符号链接拒绝与写锁全部由主进程 IPC 裁决；成功后刷新树并给可感知提示。 */
const treeRootDragOver = ref(false)

function parentDirPathOf(filePath: string): string {
  return filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '.'
}

async function importExternalPaths(sourcePaths: string[], destDirPath: string): Promise<void> {
  const unique = [...new Set(sourcePaths.filter(path => path.trim() !== ''))]
  if (unique.length === 0) {
    message.warning('未识别到可导入的外部文件')
    return
  }
  if (destDirPath !== '.' && status.isLocked(destDirPath)) {
    message.warning('目标目录已锁定，禁止导入')
    return
  }
  try {
    const result = await window.inkmind.editor.importExternal({ sourcePaths: unique, destDirPath })
    await refreshTree()
    if (result.entries.length > 0) {
      const targetLabel = destDirPath === '.' ? '工作空间根' : `"${destDirPath}"`
      message.success(`已导入 ${result.entries.length} 项到${targetLabel}`)
    }
    if (result.errors.length > 0) {
      const first = result.errors[0]
      const name = first.sourcePath.split(/[\\/]/).pop() || first.sourcePath
      message.error(result.entries.length > 0
        ? `部分条目导入失败（${result.errors.length} 项）：${name} — ${first.reason}`
        : `导入失败：${first.reason}`)
    }
  } catch (error) {
    message.error(`导入失败：${describeThrown(error)}`)
  }
}

async function handleImportExternalFiles(files: File[], destDirPath: string): Promise<void> {
  const paths = files
    .map(file => window.inkmind.editor.pathForFile(file))
    .filter(path => typeof path === 'string' && path.trim() !== '')
  await importExternalPaths(paths, destDirPath)
}

function handleTreeRootDragOver(event: DragEvent) {
  const types = Array.from(event.dataTransfer?.types ?? [])
  if (!types.includes('Files') || types.includes('application/x-inkmind-tree-node')) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  treeRootDragOver.value = true
}

function handleTreeRootDragLeave(event: DragEvent) {
  const related = event.relatedTarget as Node | null
  if (related && (event.currentTarget as HTMLElement).contains(related)) return
  treeRootDragOver.value = false
}

function handleTreeRootDrop(event: DragEvent) {
  treeRootDragOver.value = false
  const types = Array.from(event.dataTransfer?.types ?? [])
  if (!types.includes('Files') || types.includes('application/x-inkmind-tree-node')) return
  event.preventDefault()
  event.stopPropagation()
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (files.length > 0) void handleImportExternalFiles(files, '.')
}

/** 系统剪贴板文件粘贴到目录树（Explorer 复制的文件在 Chromium paste 事件里带 File 对象）：
 *  仅焦点位于目录树且非输入框时接管；树内自有剪贴板条目优先走 handlePasteEntry。 */
function handleTreePasteEvent(event: ClipboardEvent) {
  const target = event.target instanceof HTMLElement ? event.target : null
  if (!target || !target.closest('.sidebar-tree')) return
  if (isEditableTarget(target)) return
  if (clipboardEntry.value) return
  const files = Array.from(event.clipboardData?.files ?? [])
  if (files.length === 0) return
  event.preventDefault()
  const nodePath = target.closest('[data-tree-path]')?.getAttribute('data-tree-path') ?? ''
  const node = nodePath ? findTreeNode(nodePath, editor.fileTree) : null
  const destDirPath = node
    ? (node.type === 'directory' ? node.path : parentDirPathOf(node.path))
    : '.'
  void handleImportExternalFiles(files, destDirPath)
}

/** 键盘入口定位树节点：以事件目标沿 data-tree-path 上溯（真实使用中 keydown 目标即焦点节点，
 *  语义与 document.activeElement 等价且不受窗口 OS 前台状态影响）；目标在搜索框等
 *  非节点控件时返回 null，快捷键让位浏览器默认行为（输入框内复制粘贴不被劫持） */
function nodeFromKeyEvent(event: KeyboardEvent): FileTreeNodeData | null {
  const el = event.target as HTMLElement | null
  const path = el?.closest?.('[data-tree-path]')?.getAttribute('data-tree-path')
  if (!path) return null
  return findTreeNode(path, editor.fileTree)
}
/** 右键菜单的锁定入口：除合成根外的全部文件与目录（目录锁定对后代继承） */
const contextMenuLockTarget = computed(() => {
  const node = contextMenuState.value.node
  return node !== null && !node.virtual
})
/** 锁定来自祖先目录：不允许在子节点上解锁（否则会出现「解不掉的锁」），菜单置灰并提示 */
const contextMenuLockInherited = computed(() => {
  const node = contextMenuState.value.node
  if (!node) return false
  return status.isLocked(node.path) && node.lockDirect !== true
})
/** 当前条目生效锁定：重命名/删除/粘贴等写操作入口据此置灰（后端仍有一道执法） */
const contextMenuEntryLocked = computed(() => {
  const node = contextMenuState.value.node
  return node !== null && status.isLocked(node.path)
})

/** 画布标签切换/卸载前先收口其防抖落盘与源码草稿；失败则阻止切换，避免销毁组件丢修改 */
async function flushActiveCanvasTab(): Promise<boolean> {
  const tab = activeTab.value
  if (!tab || tab.kind || !hasPendingSaveForPath(tab.path)) return true
  const ok = await flushPendingSaveForPath(tab.path)
  if (!ok) {
    const failedTab = activeTab.value?.id === tab.id ? tab : editor.tabs.find(item => item.path === tab.path)
    if (failedTab) editor.activeTabId = failedTab.id
    message.warning(`文件「${tab.path}」保存失败，已取消切换`)
  }
  return ok
}

async function selectNode(node: FileTreeNodeData) {
  selection.value = null
  if (node.type !== 'file') {
    editor.selectedPath = node.path
    return
  }
  if (activeTab.value?.id !== node.path && !(await flushActiveCanvasTab())) return
  // 图片文件走只读预览标签（不建文本缓冲、不读文本）：必须先于 text===false 分支——
  // 图片节点 text 同样为 false，落在下方会被误判为「不可预览的二进制」
  if (node.image) {
    if (!await editor.openImageTab(node)) return
    editor.selectedPath = node.path
    return
  }
  // 二进制文件仅展示（主进程 readTree 标记 text:false）：打开只会产生乱码，先给明确说明
  if (node.text === false) {
    message.info(C().uiMessages.previewTextFileOnly)
    return
  }
  editor.selectedPath = node.path
  const alreadyOpen = Boolean(fileTabForPath(node.path))
  if (alreadyOpen) {
    editor.openTab(node)
    return // 已打开的标签保留内存内容，不重读磁盘
  }
  editor.openTab(node)
  const expectedPath = node.path
  // 新标签先以空缓冲挂载：读盘在途时编辑区只读，杜绝键入被读盘结果覆盖
  openingPaths.add(expectedPath)
  try {
    const result = await window.inkmind.editor.readFile(expectedPath)
    // 竞态防护：读取期间用户可能已切换到其他标签。只要该标签仍存在就写入内容；
    // 若要求"必须是活动标签"，快速切换时内容会被丢弃，标签永久为空，
    // 再次点击命中 alreadyOpen 提前返回不重读，编辑后自动保存会覆盖磁盘原文件
    const loadedTab = fileTabForPath(expectedPath)
    if (!loadedTab) return
    // 缓冲键取 tab.id（按路径查找显式化防漂移）
    editor.setTabContent(loadedTab.id, result.content, false)
    // 读盘即磁盘事实（写前比较的基准）
    editor.setTabDiskContent(loadedTab.id, result.content)
    // 程序化读盘：整篇载入不得计入"今日码字"（只统计用户编辑产生的增量）
    syncWordCountBaseline(expectedPath, result.content)
  } catch (error) {
    const failedTab = fileTabForPath(expectedPath)
    if (failedTab) editor.closeTab(failedTab.id)
    message.error(`读取文件失败：${describeThrown(error, '请重试')}`)
  } finally {
    openingPaths.delete(expectedPath)
  }
}

function toggleNode(node: FileTreeNodeData) {
  node.expanded = !node.expanded
}

async function selectTab(tabId: string) {
  try {
    const target = editor.tabs.find(tab => tab.id === tabId)
    if (tabId !== editor.activeTabId && !(await flushActiveCanvasTab())) return
    const isCanvasTab = Boolean(target && isVisualKind(target) && target.kind !== 'diff')
    if (isCanvasTab) {
      if (!await editor.activateVisualTab(tabId)) return
    }
    selection.value = null
    if (!isCanvasTab) editor.activeTabId = tabId
    // 标签切换 → 目录树联动：树选中项必须跟着活动标签走。
    // 树点击一侧已同步（selectNode 各分支写 editor.selectedPath），标签切换一侧此前不写，
    // 于是「点了标签 B、树还高亮 A」——多标签场景下这个错位一直在。
    // 例外只有 diff 标签（版本对比）：对比是「在两个版本之间看差异」，
    // 没有唯一对应的树条目，用户选中某章后再看对比不该把树选择冲掉。
    // 其余标签（文本 / 档案 / 字段注册表 / 图片）各自都恰好对应一个树条目，恒联动。
    if (target && target.kind !== 'diff' && editor.selectedPath !== target.path) {
      syncTreeSelectionTo(target.path)
    }
  } catch (error) {
    message.error(`操作已取消：${describeThrown(error)}`)
  }
}

function handleEditorChange(content: string) {
  // 替换飞行期双路径键盘封锁的第二道：遮罩聚焦收纳可能逃逸（Tab 穿透/IME），
  // change 入口一律拒绝并发编辑——键入不入缓冲，不与替换完成后的 setTabContent 覆盖竞争
  if (replaceOverlay.value) return
  const tab = activeTab.value
  if (!tab) return
  // 锁定态 CodeMirror 只读（EditorCanvas 的只读 Compartment），用户编辑事件不可能到达；
  // 程序化 setTabContent 回环被编辑器装载层抑制（文档与缓冲一致时不派发 change），也不会触发本函数
  editor.setTabContent(tab.id, content)
  scheduleTabSave(tab.id, tab.path)
}

/** 防抖自动保存：按标签 id 排队，写入时以捕获的 tabPath 落盘 */
function scheduleTabSave(tabId: string, tabPath: string) {
  saveTimers.schedule(tabId, version => { void writeTab(tabId, tabPath, version) })
}

/** 单次落盘入口：同一标签按 tabWriteChains 串行，后一次写入等前一次回执后才读 CAS 基准。
 *  performWriteTab 成功按版本号标记 saved，失败回退 dirty 并提示；返回是否已写盘（全局替换 flush 据此剔除失败文件）。
 *  allowDivergence：仅「保留我的版本」使用——用户已明确授权覆盖，横幅在写盘成功前不撤（撤早了
 *  测试/用户会以为已落定，Ctrl+S 可能在首个写入在途时再发一次）。 */
function writeTab(tabId: string, tabPath: string, version?: number, options: { allowDivergence?: boolean; manual?: boolean } = {}): Promise<boolean> {
  const previous = tabWriteChains.get(tabId) ?? Promise.resolve(true)
  const run = previous.catch(() => false).then(() => performWriteTab(tabId, tabPath, version, options))
  tabWriteChains.set(tabId, run)
  const settle = () => {
    if (tabWriteChains.get(tabId) === run) tabWriteChains.delete(tabId)
  }
  void run.then(settle, settle)
  return run
}

async function performWriteTab(tabId: string, tabPath: string, version?: number, options: { allowDivergence?: boolean; manual?: boolean } = {}): Promise<boolean> {
  if (!editor.tabs.some(item => item.id === tabId)) return false
  // §一-34：磁盘分叉未裁决前拦截自动保存，防止防抖定时器静默覆盖磁盘新内容
  if (!options.allowDivergence && diskDivergencePaths.has(tabPath)) return false
  const latestContent = editor.editorContents[tabId]?.content || ''
  editor.setTabSaveState(tabId, 'saving')
  // 自写标记先行：回声事件先于 invoke 回执入队，下一 dirty 窗口可能在回执前到达——
  // 标记须在落盘发起前就位，兜底判别才覆盖该竞态；失败路径清除标记
  rememberSelfWrite(tabPath, latestContent)
  try {
    // 写前比较并交换（CAS）：带上「最后已知在磁盘上」的内容，磁盘已被外部改动就拒写
    // （主侧抛 writeConflictDetected）——自动保存的防抖窗口里外部改过同一文件时，
    // 旧缓冲不会被写回去（外部的新内容不再被静默覆盖）。
    const expectedContent = editor.tabDiskContent(tabId)
    await window.inkmind.editor.writeFile({
      filePath: tabPath,
      content: latestContent,
      ...(expectedContent === undefined ? {} : { expectedContent }),
    })
    // 写成功：写进去的内容就是新的磁盘事实（下一轮 CAS 的基准）。
    // 标签可能在 IPC 在途期间被关闭：已关闭标签不得回填（会留下永不回收的 diskContents 键，
    // 且该基准属于一个已不存在的编辑现场）；落盘本身已发生，调用方按返回值收口即可。
    if (editor.tabs.some(item => item.id === tabId)) editor.setTabDiskContent(tabId, latestContent)
    if (editor.tabs.some(item => item.id === tabId)) {
      const current = editor.editorContents[tabId]?.content === latestContent && (version === undefined || saveTimers.isCurrent(tabId, version))
      editor.setTabSaveState(tabId, current ? 'saved' : 'dirty')
    }
    return true
  } catch (error) {
    clearSelfWrite(tabPath)
    editor.setTabSaveState(tabId, 'dirty')
    // CAS 冲突 = 磁盘已被外部改动：走分叉横幅（用户的未保存版本与外部版本都保住），
    // 不弹「自动保存失败」——那会把外部改动说成故障，且横幅才有处置入口。
    if (isDiskConflictError(error)) {
      diskDivergencePaths.add(tabPath)
      if (options.manual) message.warning(C().uiMessages.editorDiskDivergenceSaveBlocked)
      return false
    }
    if (options.manual) {
      notify(APP_NAME, `保存失败：${describeThrown(error)}`)
      message.error(`保存失败：${describeThrown(error)}`)
    } else {
      message.error(`自动保存失败：${describeThrown(error)}`)
    }
    return false
  }
}

/** 写前比较失败（磁盘已被外部改动）：主侧抛 writeConflictDetected */
function isDiskConflictError(error: unknown): boolean {
  return describeThrown(error).includes(C().uiMessages.writeConflictDetected)
}

async function saveActive() {
  const tab = activeTab.value
  if (!tab) return
  // 画布标签（.mind/.tl/.rel 的文件标签，kind 为 undefined → activeGraphKind 非空）：
  // 画布编辑器自持草稿与落盘车道，Ctrl+S / 命令面板保存必须落到它自己的保存入口，
  // 不得落进下方文本保存车道（画布标签无文本缓冲，只会误报「无未保存修改」）。
  if (activeGraphKind.value) {
    if (visualEditor.value?.saveActive) {
      await visualEditor.value.saveActive()
      return
    }
    message.info(C().uiMessages.editorVisualCommandUnsupported)
    return
  }
  // 视觉标签只读：图片无保存语义（diff 对比面由 saveActiveOrDiff 的 diff 分支处理，不会走到这里）。
  if (isVisualKind(tab)) {
    message.info(C().uiMessages.editorVisualCommandUnsupported)
    return
  }
  // 在途写盘不得重入：两次 writeFile 并发落盘顺序无保障，后完成的旧内容会把 CAS 基准打回旧值，
  // 下一次自动保存随即被判成「外部改动」而出现假分叉（其余写入口均在动手前拦 saving，此处同口径）
  if (editor.editorContents[tab.id]?.saveState === 'saving') {
    message.warning(saveBusyMessage('保存'))
    return
  }
  // §一-34：磁盘分叉未裁决前拦截保存，防止用户未注意横幅而静默覆盖磁盘新内容
  if (diskDivergencePaths.has(tab.path)) {
    message.warning(C().uiMessages.editorDiskDivergenceSaveBlocked)
    return
  }
  if (status.isLocked(tab.path)) {
    message.warning(C().uiMessages.fileLockedEditRefused)
    return
  }
  // clean/saved 态无需落盘（saved 语义即缓冲与磁盘一致）：避免重复写盘、
  // 保存指示灯 saved→saving→saved 闪烁与版本仓库空快照记录
  if (['clean', 'saved'].includes(editor.editorContents[tab.id]?.saveState || 'clean')) {
    message.info(C().uiMessages.noUnsavedChanges)
    return
  }
  // 手动保存前取消在途防抖定时器（保留版本号）：内容此刻即最新，取消无丢失风险，
  // 否则 300ms 内排程的 writeTab 会重复落盘；cancelPending 保留版本号，
  // 使已完成的旧写入仍能经 isCurrent 判定过期，不误报 dirty
  // （置于锁定/脏检查之后：早退路径不得吞掉已在途的防抖保存）
  saveTimers.cancelPending(tab.id)
  // 与自动保存共用同一条 tabWriteChains 串行车道：后一次写入等前一次回执后才读 CAS 基准，
  // 手动保存不再绕过队列与在途自动保存并发写盘（旧实现会拿旧快照冲突或覆盖新内容）
  await writeTab(tab.id, tab.path, undefined, { manual: true })
}

async function closeTab(tabId: string) {
  if (await prepareCloseTabs([tabId])) editor.closeTab(tabId)
}

// 批量关闭入口（closeOtherTabs/closeTabsToLeft/... 的调用方）会保留 pinned 标签：防抖定时器清理
// 须与实际关闭集合对齐，否则仍打开的 pinned dirty 标签在途排程被清掉，防抖窗口内的内容不再自动落盘
function closableIds(ids: string[]): string[] {
  return ids.filter(id => !editor.isPinned(id))
}

let closingBuffers = false
async function prepareCloseTabs(ids: string[]): Promise<boolean> {
  if (closingBuffers) return false
  const selected = new Set(ids)
  const tabs = editor.tabs.filter(tab => selected.has(tab.id))
  if (tabs.some(tab => editor.editorContents[tab.id]?.saveState === 'saving')) {
    message.warning(saveBusyMessage('关闭'))
    return false
  }
  for (const tab of tabs) saveTimers.cancelPending(tab.id)
  // 版本对比标签的右栏草稿不在 editorContents 里，dirty 判据由 diffDrafts 提供：
  // Esc / 标签 × / 关窗都经过本函数，未保存的右栏修改必须和文件标签一样先问过用户。
  const dirtyDiffTabs = tabs.filter(tab =>
    tab.id.startsWith(DIFF_VERSION_PREFIX)
    && isDiffDraftDirty(versionDraftKey(tab.id.slice(DIFF_VERSION_PREFIX.length)))
  )
  if (dirtyDiffTabs.length > 0) {
    const ok = await confirm({
      title: '关闭版本对比',
      content: `${dirtyDiffTabs.map(tab => tab.name).join('、')} 的右栏修改尚未恢复写入，关闭后这些修改将丢失。`,
      positiveText: '丢弃修改',
      negativeText: '取消',
    })
    if (!ok) {
      // 草稿清理/取消关闭后防抖排程已取消：恢复仍 dirty 标签的自动保存，避免未再键入的修改滞留内存
      rescheduleDirtySaves(tabs)
      return false
    }
  }
  const dirty = tabs.filter(tab => editor.editorContents[tab.id]?.saveState === 'dirty')
  closingBuffers = true
  try {
    if (dirty.length) {
      const decision = await confirmUnsaved({ title: '存在未保存修改', content: `以下文件包含未保存内容：${dirty.map(tab => tab.path).join('、')}。关闭对话框可继续编辑。` })
      if (decision === 'cancel') {
        // cancelPending 已清除的防抖排程不会自行复活：取消关闭后对仍 dirty 的标签重新排程，
        // 否则用户继续编辑但不再键入时内容无限期滞留内存（崩溃即丢失），违背防抖自动保存契约
        rescheduleDirtySaves(tabs)
        return false
      }
      if (decision === 'save') {
        for (const tab of dirty) {
          await writeTab(tab.id, tab.path)
          // 写盘失败（writeTab 回落 dirty）时中止关闭并恢复排程：与 cancel 分支同口径，
          // 失败标签不得停留在「无在途保存的 dirty」状态
          if (['dirty', 'saving'].includes(editor.editorContents[tab.id]?.saveState || 'clean')) {
            rescheduleDirtySaves(tabs)
            // 失败可能发生在后台标签：切到冲突标签让分叉横幅可见，并给出明确原因
            //（否则用户只看到「窗口关不掉」，横幅在非活动标签上根本不渲染）
            const conflicted = dirty.find(item => diskDivergencePaths.has(item.path))
            if (conflicted) {
              editor.activeTabId = conflicted.id
              message.warning(`文件「${conflicted.path}」已被外部更新，请先处理分叉横幅后再关闭`)
            } else {
              message.warning(`文件「${tab.path}」保存失败，已取消关闭`)
            }
            return false
          }
        }
      }
    }
    // 画布标签（.mind/.tl/.rel）的脏态与源码草稿在组件本地：先 flush，失败则保留标签不销毁组件
    for (const tab of tabs) {
      if (!hasPendingSaveForPath(tab.path)) continue
      if (!(await flushPendingSaveForPath(tab.path))) {
        editor.activeTabId = tab.id
        message.warning(`文件「${tab.path}」保存失败，已取消关闭`)
        return false
      }
    }
    saveTimers.clearMany(ids)
    return true
  } finally { closingBuffers = false }
}

/** 取消关闭后恢复防抖自动保存排程（见 prepareCloseTabs cancel 分支）：仅覆盖仍 dirty 的标签 */
function rescheduleDirtySaves(tabs: Array<{ id: string; path: string }>): void {
  for (const tab of tabs) {
    if (editor.editorContents[tab.id]?.saveState === 'dirty') scheduleTabSave(tab.id, tab.path)
  }
}

async function closeTabs(ids: string[]) {
  const closable = closableIds(ids)
  if (await prepareCloseTabs(closable)) for (const id of closable) editor.closeTab(id)
}

function closeOthers(keepId: string) {
  void closeTabs(editor.tabs.filter(tab => tab.id !== keepId).map(tab => tab.id))
}

function closeLeftTabs(tabId: string) {
  const index = editor.tabs.findIndex(tab => tab.id === tabId)
  if (index !== -1) void closeTabs(editor.tabs.slice(0, index).map(tab => tab.id))
}

function closeRightTabs(tabId: string) {
  const index = editor.tabs.findIndex(tab => tab.id === tabId)
  if (index !== -1) void closeTabs(editor.tabs.slice(index + 1).map(tab => tab.id))
}

function closeAllTabs() {
  void closeTabs(editor.tabs.map(tab => tab.id))
}



/**
 * 动态快捷操作（选区工具栏/右键菜单）：本质是"快捷发送固定提示词"。
 * 与浮窗定位一致——针对当前文件的就地修改，经浮窗代理执行并直写落盘（版本历史可回滚）。
 *
 * 交互契约：全自动——打开悬浮窗、带上选区提交提示词并开始对话，用户不必再点一次发送。
 * 一轮快捷动作 = 一次全新的使用：上一轮的对话记录与状态展示不得残留到新一轮
 * （清空由 store 的 runSelectionAction 在发送之前完成，见该方法注释）。
 */
async function handleCustomAssist(action: SelectionActionConfig, selected: EditorSelection) {
  const path = activeTab.value?.path
  if (!path) return
  if (status.isLocked(path)) {
    message.warning(C().uiMessages.fileLockedEditRefused)
    return
  }
  if (floating.hasActiveTask || (aiMode.activeMode && aiMode.activeMode !== 'assistant')) {
    message.warning(C().uiMessages.aiMutexEntry)
    return
  }
  await floating.runSelectionAction(action.prompt, selected)
}
/** 确保 path 对应标签存在且缓冲已载入磁盘内容；activate=false 时保持当前激活标签（diff 审阅等场景焦点不得被抢）；
 *  missingAsEmpty=true 时磁盘文件不存在（已被删除/移动）按空内容接管——版本时间线「查看当前版本」语义：
 *  版本记录仍在、磁盘文件已删，当前版本 = 空内容；返回本次是否已读盘，调用方可据此跳过重复读取 */
async function ensureTabForPath(path: string, options?: { missingAsEmpty?: boolean }): Promise<boolean> {
  if (activeTab.value && activeTab.value.id !== path && !(await flushActiveCanvasTab())) return false
  let node = findTreeNode(path, editor.fileTree)
  if (node && node.type !== 'file') node = null
  const existingTab = fileTabForPath(path)
  if (!node && !existingTab) {
    const name = baseName(path)
    node = { type: 'file', name, path }
  }
  // 新建标签时 openTab 只会初始化空缓冲（键必然存在），须以"标签是否已存在"判断读盘，
  // 否则从遮罩/文件树打开未打开过的文件时缓冲为空，继续输入会覆盖磁盘原文件
  const needsLoad = !existingTab
  if (node) editor.openTab(node)
  else if (existingTab) editor.activeTabId = existingTab.id
  if (needsLoad) {
    let result: Awaited<ReturnType<typeof window.inkmind.editor.readFile>>
    // 同上：空缓冲挂载到读盘完成期间编辑区只读（ensureTabForPath 可能激活新标签）
    openingPaths.add(path)
    try {
      result = await window.inkmind.editor.readFile(path)
    } catch (error) {
      openingPaths.delete(path)
      // 文件已被删除且调用方声明按空内容接管（版本时间线「查看当前版本」）：文件不存在即无内容可覆盖，
      // 保留标签按空文件装载；空内容 + 干净态不触发自动保存，用户键入才经保存车道重建文件
      if (options?.missingAsEmpty && isMissingFileError(error)) {
        const emptyTab = fileTabForPath(path)
        if (!emptyTab) return false
        detachedPaths.add(path)
        editor.setTabContent(emptyTab.id, '', false)
        syncWordCountBaseline(path, '')
        return true
      }
      // 读盘失败不得残留空缓冲标签：本分支的标签必为本次 openTab 新开，
      // 空缓冲处于激活态时继续输入会把空/半截内容经防抖自动保存写回真实路径
      // （与 selectNode 失败路径同口径：关闭本次新开的标签后上抛，由调用方提示）
      const failedTab = fileTabForPath(path)
      if (failedTab) editor.closeTab(failedTab.id)
      throw error
    }
    openingPaths.delete(path)
    // 竞态防护：读取期间标签可能已被关闭
    const loadedTab = fileTabForPath(path)
    if (!loadedTab) return false
    // 缓冲键取 tab.id（按路径查找显式化防漂移）
    editor.setTabContent(loadedTab.id, result.content, false)
    // 读盘即磁盘事实（写前比较的基准）
    editor.setTabDiskContent(loadedTab.id, result.content)
    syncWordCountBaseline(path, result.content)
    return true
  }
  // 标签已存在且无需读盘：本来就是成功态。
  // 返回值只表达成败（false = 失败），调用方据此提示「保存失败/取消打开」，
  // 把「无需加载」也报成 false 会让已打开文件的搜索预览/版本查看被误判为失败。
  return true
}

/** store 视觉标签入口的宿主守卫：文本标签切换用真实写盘链。 */
async function guardVisualTabTransition(transition: VisualTabTransition): Promise<boolean> {
  const existing = transition.existing
  if (!existing || existing.kind === 'image') return true
  const state = editor.editorContents[existing.id]?.saveState
  if (state === 'saving') {
    message.warning(saveBusyMessage('关闭'))
    return false
  }
  if (state !== 'dirty') return true
  const decision = await confirmUnsaved({
    title: '存在未保存修改',
    content: `${existing.path} 包含未保存内容：保存后继续、放弃修改或取消本次操作。关闭对话框可继续编辑。`,
  })
  if (decision === 'cancel') return false
  if (decision === 'save' && !(await writeTab(existing.id, existing.path))) {
    message.warning(C().uiMessages.saveCancelledNotSaved)
    return false
  }
  return true
}
editor.setVisualTabGuard(guardVisualTabTransition)
onUnmounted(() => editor.setVisualTabGuard(null))

// 对比标签关闭即丢弃右栏草稿：同一变更记录再次打开对比恒为历史基线（未保存编辑不残留的用户契约）；
// 文件/图像标签关闭同步清理按标签留存的内存态（字数基线/磁盘变更回读序号），长会话反复开关标签不累积泄漏。
// Set 快照差集（prev 有而现无）：map 生成新数组引用触发 watch，不经字符串拼接序列化
let prevAliveTabIds = new Set(editor.tabs.map(tab => tab.id))
watch(() => editor.tabs.map(tab => tab.id), ids => {
  const alive = new Set(ids)
  for (const id of prevAliveTabIds) {
    if (alive.has(id)) continue
    if (id.startsWith(DIFF_VERSION_PREFIX)) dropDiffDraft(versionDraftKey(id.slice(DIFF_VERSION_PREFIX.length)))
    wordCountBaselines.delete(id)
    // 按 path 键控的两项：文件类标签 id === path，diff 标签 id 带前缀、其 path 随标签关闭一并失效
    fileChangeReadSequences.delete(id)
    diskDivergencePaths.delete(id)
    // 自写回声台账同样按 path 键控（键存整篇内容）：正常保存成功后条目会一直留到下次
    // 分叉检测消费，标签关闭不清就会随长会话反复开关标签持续滞留全文
    clearSelfWrite(id)
  }
  prevAliveTabIds = alive
})

/** 版本对比 diff 标签：IDEA 式 diff editor 落在编辑区；恢复动作复用 restoreVersion 的确认与三层保护链 */
const versionPreview = ref<VersionDiffResponse | null>(null)
// 版本对比取数失败态：失败只弹 toast 会让标签停留在 n-spin 永久转圈且按钮全禁用，
// 与树加载失败区（tree-error + 重试）同口径给出错误占位与重试出口
const versionLoadError = ref('')
const showRestorePreview = ref(true)
/** 恢复预览右栏草稿（= 点「保存」将写入磁盘的内容）：按 versionId 存于草稿模块，关闭对比标签即丢弃 */
const versionDraft = ref('')
let versionRequestSequence = 0
const activeDiffVersionId = computed(() => {
  const id = activeTab.value?.id
  return id?.startsWith(DIFF_VERSION_PREFIX) ? id.slice(DIFF_VERSION_PREFIX.length) : null
})
// 离开版本对比标签即作废在途请求；重新进入（含标签间切换）按 versionId 重新取数，避免空白或陈旧对比
watch(activeDiffVersionId, (id, previous) => {
  if (id === null) {
    versionRequestSequence += 1
    versionPreview.value = null
    versionLoadError.value = ''
    return
  }
  if (id !== previous && versionPreview.value?.versionId !== id) {
    // 对比标签间切换先清空陈旧预览：IPC 往返期间面板不得显示上一版本的路径/差异，
    // 「恢复此版本」按钮经 :disabled="!versionPreview" 随之禁用，杜绝对旧 versionId 发起恢复
    versionPreview.value = null
    versionLoadError.value = ''
    void openVersionDiff(id)
  }
})

/** 打开（或激活）版本对比 diff 标签：先取差异再以文件名为标签名落位，避免占位名二次改名 */
async function openVersionDiff(versionId: string) {
  const sequence = ++versionRequestSequence
  try {
    const diff = await window.inkmind.agent.getVersionDiff({ versionId })
    if (sequence !== versionRequestSequence) return
    versionPreview.value = diff
    versionLoadError.value = ''
    showRestorePreview.value = true
    versionDraft.value = getDiffDraft(versionDraftKey(versionId)) ?? diff.beforeContent
    // 基线先登记再展示：关闭标签时的 dirty 判定据此区分「没动过」与「改过」
    setDiffBaseline(versionDraftKey(versionId), diff.beforeContent)
    const diffTabId = DIFF_VERSION_PREFIX + versionId
    editor.openDiffTab({
      id: diffTabId,
      name: `${diff.filePath.split('/').pop()} · 版本对比`,
      path: diff.filePath,
    }, { activate: false })
    if (sequence === versionRequestSequence) await selectTab(diffTabId)
  } catch (error) {
    if (sequence !== versionRequestSequence) return
    versionLoadError.value = `读取版本失败：${describeThrown(error)}`
    message.error(versionLoadError.value)
  }
}

/** 版本对比取数失败后的重试出口：错误占位区的按钮回调 */
function retryVersionDiff() {
  const id = activeDiffVersionId.value
  if (!id) return
  versionLoadError.value = ''
  void openVersionDiff(id)
}

function closeActiveDiffTab() {
  const id = activeDiffVersionId.value
  // 统一走 closeTab → prepareCloseTabs：Esc / 工具栏按钮 / 标签 × 都必须经过右栏 dirty 确认
  if (id) void closeTab(DIFF_VERSION_PREFIX + id)
}

function handleVersionDraftUpdate(content: string) {
  const id = activeDiffVersionId.value
  if (!id) return
  versionDraft.value = content
  setDiffDraft(versionDraftKey(id), content)
}

function resetVersionDraft() {
  const preview = versionPreview.value
  const id = activeDiffVersionId.value
  if (!preview || !id) return
  versionDraft.value = preview.beforeContent
  setDiffDraft(versionDraftKey(id), preview.beforeContent)
}

/** 版本对比标签的保存入口：右栏恢复目标（含手动编辑）写盘，复用 restoreVersion 的确认与三层保护链 */
async function saveVersionDraft() {
  const preview = versionPreview.value
  if (!preview || versionBusy.value) return
  if (!versionDraft.value.trim()) {
    message.warning(C().uiMessages.diffContentEmptyDenied)
    return
  }
  if (versionDraft.value === preview.currentContent) {
    message.info(C().uiMessages.diffNoChangesToWrite)
    return
  }
  // await 前捕获对比标签 id：restoreVersion 内部 ensureTabForPath 会激活文件标签，
  // activeDiffVersionId 随之置 null，事后再经 closeActiveDiffTab 关闭恒为 no-op（对比标签残留）
  const diffTabId = DIFF_VERSION_PREFIX + preview.versionId
  // 未编辑的草稿即纯恢复：content 缺省让主进程与确认文案走回滚原语义
  const content = versionDraft.value === preview.beforeContent ? undefined : versionDraft.value
  const ok = await restoreVersion(preview.versionId, preview.filePath, content)
  if (ok) {
    // 已写盘的草稿基线收敛到落盘内容：恢复成功后磁盘即右栏所见，dirty 判据与磁盘事实对齐——
    // 否则随后的关签（含 Esc / 关闭对比按钮）会就一次已经成功的写入弹「修改将丢失」的虚假确认
    const draftKey = versionDraftKey(preview.versionId)
    setDiffDraft(draftKey, versionDraft.value)
    setDiffBaseline(draftKey, versionDraft.value)
    editor.closeTab(diffTabId)
  }
}

/** Ctrl+S / 命令面板统一保存入口：diff 标签写该对比右栏草稿，其余标签走常规保存 */
function saveActiveOrDiff() {
  const tab = activeTab.value
  if (tab?.kind !== 'diff') {
    void saveActive()
    return
  }
  if (activeDiffVersionId.value) {
    if (showRestorePreview.value) void saveVersionDraft()
    else message.info(C().uiMessages.versionReadonlyArchive)
  }
}

async function handleAgentDone(payload: DonePayload) {
  // 批量生成任务：writing store 自行订阅同一事件流并以进度聚合通知；
  // 此处通用完成通知会让同一次运行弹两条系统通知（批量对话框通知 + 本通知）
  if (writing.isBatchTask(payload.taskId)) return
  // 终态守卫返回值：false = 孤儿/迟到 DONE 或消息已终态（如用户中止前任务恰完成），不弹通知
  const settled = (floating.isFloatingTask(payload.taskId) || floating.adoptPendingTask(payload.taskId))
    ? floating.markStreamingDone(payload.taskId, payload.finishReason, payload.truncated === true)
    : chat.markStreamingDone(payload.taskId, payload.finishReason, payload.truncated === true)
  // 用户主动中止的任务（主进程转发 finishReason='aborted'）不弹「已完成」通知，与中止终态一致
  if (settled && payload.finishReason !== 'aborted') notify(APP_NAME, 'AI 回复已完成')
}

/** 采用/恢复前置：目标文件脏缓冲先落盘为用户版本，写盘操作绝不吞掉未保存输入；返回 false 中止调用方 */
async function flushDirtyBuffer(filePath: string, retryNoun: string): Promise<boolean> {
  const tab = fileTabForPath(filePath)
  const buffer = tab ? editor.editorContents[tab.id] : undefined
  if (buffer?.saveState === 'saving') {
    message.warning(saveBusyMessage(retryNoun))
    return false
  }
  if (tab && buffer?.saveState === 'dirty') {
    saveTimers.cancelPending(tab.id)
    const content = buffer.content
    // 与自动保存同一条写盘车道：CAS 基准、自写标记与磁盘事实回填都走 writeTab，
    // 不得在这里另开一条无条件覆盖（恢复历史/消息回滚前的「先存脏缓冲」同样要拦住外部改动）。
    if (!(await writeTab(tab.id, tab.path))) {
      message.warning(`目标文件在磁盘上已被外部更新，请先在编辑器顶部横幅处理后再${retryNoun}`)
      return false
    }
    if (editor.editorContents[tab.id]?.content !== content) {
      message.warning(`编辑器内容在保存期间发生变化，请重新发起${retryNoun}`)
      return false
    }
  }
  return true
}

/** 恢复历史版本：一次确认直达落盘。内容不丢失的三层保障——
 *  1. 编辑器未保存修改先落盘生成用户版本；2. 磁盘相对版本记录漂移时主进程 force 分支先落保护版本再覆盖；
 *  3. 全部历史版本永久保留在版本库，任何覆盖都可再次恢复。 */
/** 单文件恢复的核心链（确认之外的全部动作）：批量恢复逐项复用同一实现，
 *  两处口径（脏缓冲先存、磁盘漂移 force 重试、版本回读与事件推送）不会分叉 */
async function applyVersionRollback(versionId: string, filePath: string, content?: string, quiet = false): Promise<boolean> {
  if (!(await flushDirtyBuffer(filePath, '恢复'))) return false
  let result = await window.inkmind.agent.rollbackVersion({ versionId, content })
  // 磁盘相对版本记录漂移（外部编辑器写盘等）：force 重试，主进程先把当前磁盘内容落为保护版本再覆盖
  if (!result.success) result = await window.inkmind.agent.rollbackVersion({ versionId, force: true, content })
  if (!result.success) {
    versionRevision.value += 1
    scheduleTreeRefresh()
    if (!quiet) message.error(C().uiMessages.restoreBlockedByExternalLock)
    return false
  }
  await ensureTabForPath(result.filePath)
  await handleFileChange(result.fileChange)
  return true
}

async function restoreVersion(versionId: string, filePath: string, content?: string): Promise<boolean> {
  if (versionBusy.value) return false
  const tab = fileTabForPath(filePath)
  const dirty = tab ? editor.editorContents[tab.id]?.saveState === 'dirty' : false
  versionBusy.value = true
  try {
    const ok = await confirm({
      title: '恢复历史版本',
      content: `将把「${content === undefined ? '该次写入前的内容' : '右栏编辑后的恢复目标'}」写入「${filePath}」。${dirty ? '编辑器中未保存的修改会先保存为用户版本；' : ''}当前磁盘内容不会丢失（已在版本历史中，有新变化时自动另存保护版本），所有版本均可随时再次恢复。`,
      positiveText: '恢复',
      negativeText: '取消',
    })
    if (!ok) return false
    const restored = await applyVersionRollback(versionId, filePath, content)
    if (restored) message.success(content === undefined ? '已恢复到该版本写入前的内容' : '已将右栏恢复目标写入磁盘')
    return restored
  } catch (error) {
    versionRevision.value += 1
    scheduleTreeRefresh()
    message.error(`恢复失败：${describeThrown(error)}`)
    return false
  } finally {
    versionBusy.value = false
  }
}

/** 任务级批量恢复的执行体（不含确认）：按给定执行序串行复用单文件恢复链（同目标写入需串行化）。
 *  调用方负责传入**逆时间序**（最新写入在前、同消息内逆序）——只有这个顺序能让同一文件的多次写入
 *  逐级退回到「最早一次写入之前」，且每一步的漂移校验都对得上。
 *  失败项（已被用户改动导致漂移、文件已删）跳过并计数，不中断其余恢复。
 *  消息操作的影响面板与消息卡批量回滚共用本实现（两者独立结算）。 */
async function executeFileRollbacks(items: { versionId: string; filePath: string }[]): Promise<boolean> {
  if (versionBusy.value || items.length === 0) return false
  versionBusy.value = true
  try {
    let restored = 0
    for (const item of items) {
      if (await applyVersionRollback(item.versionId, item.filePath, undefined, true)) restored += 1
    }
    const skipped = items.length - restored
    if (skipped === 0) message.success(replacePlaceholder(ROLLBACK_UI.rollbackBatchDone, '{restored}', String(restored)))
    else message.warning(replacePlaceholder(
      replacePlaceholder(ROLLBACK_UI.rollbackBatchPartial, '{restored}', String(restored)),
      '{skipped}', String(skipped),
    ))
    return true
  } catch (error) {
    versionRevision.value += 1
    scheduleTreeRefresh()
    message.error(`恢复失败：${describeThrown(error)}`)
    return false
  } finally {
    versionBusy.value = false
  }
}

/** 消息卡的任务级批量恢复：一次确认后逆时间序执行 executeFileRollbacks（与影响面板同一条回滚链）。
 *  批量落盘后唯一的省力退路：逐文件点「恢复此版本」在数十项时不可接受。 */
async function rollbackFileChanges(items: { versionId: string; filePath: string }[]): Promise<boolean> {
  if (versionBusy.value || items.length === 0) return false
  const ok = await confirm({
    title: ROLLBACK_UI.rollbackBatch,
    content: replacePlaceholder(ROLLBACK_UI.rollbackBatchBody, '{count}', String(items.length)),
    positiveText: '恢复',
    negativeText: '取消',
  })
  if (!ok) return false
  // 消息 fileChanges 按写入先后排列：反转后交给执行体（最新写入先回退）
  return executeFileRollbacks([...items].reverse())
}

async function abortAi() {
  if (aiMode.activeMode === 'chat') await chat.abortChat()
  else if (aiMode.activeMode === 'assistant') await floating.abort()
  else if (aiMode.activeMode === 'batch') await writing.cancelBatch()
  else if (aiMode.activeMode === 'workflow') {
    const runId = aiMode.taskId
    const run = workflow.activeRun
    if (runId && run) await workflow.abortRun(run.novelId, runId).catch(e => message.error(describeThrown(e, '中止失败')))
    else {
      message.warning(C().workflow.ui.abortFinished)
      void workflow.loadRuns(novelId.value).catch(e => message.error(describeThrown(e, '同步失败')))
    }
  }
  else {
    // 无占槽任务（如审批卡残留而任务已异常收口，任务条仍显示「等待授权」）：
    // 中止入口不得静默 no-op——按钮闪一下「中止中…」又复位，用户无从判断发生了什么
    message.info(C().uiMessages.noActiveAiTask)
  }
}

// 非阻塞任务条：遮罩降级后运行态的唯一全局可见入口（归属标签 + 进度 + 中止）；
// 批量任务经 aiMode.activate('batch') 占槽（互斥真源），展示标签仍以 writing.isBatchRunning 优先判定；
// 工作流经 aiMode.activate('workflow') 占槽，面板收起时运行态同样全局可见
const taskBarLabel = computed(() => {
  if (approvals.pending.length > 0) return `等待授权（${approvals.pending.length}）——打开 AI 助手处理`
  if (writing.isBatchRunning) return '批量生成中'
  if (aiMode.activeMode === 'chat') return '右侧对话生成中'
  if (aiMode.activeMode === 'assistant') return '写作助手生成中'
  if (aiMode.activeMode === 'workflow') return '工作流运行中'
  return ''
})

/** 面板收起时仍需要用户处理的项：待作答问题 + 待审批请求（两者都不补齐，界面会假装「正在生成」而任务实际卡住） */
const hiddenAttentionCount = computed(() => questions.pending.length + approvals.pending.length)

function handleTaskBarAbort() {
  if (writing.isBatchRunning) {
    void writing.cancelBatch()
    return
  }
  void abortAi()
}


/** 右栏不感知编辑器当前打开文件：显式「引用当前文件」按钮把活动可编辑标签挂载进本轮上下文，
 *  与工作空间选文件走同一 fileScope 授权链路；无打开文件或已挂载时按钮禁用 */
const currentFileScopePath = computed(() => editor.activeFilePath)
const currentFileInScope = computed(() => {
  const path = currentFileScopePath.value
  return path !== undefined && chat.fileScope.some(item => item.path === path)
})
const canAttachCurrentFile = computed(() => currentFileScopePath.value !== undefined && !currentFileInScope.value)
const currentFileScopeTitle = computed(() => {
  if (currentFileScopePath.value === undefined) return SCOPE_BAR.currentFileUnavailableTitle
  if (currentFileInScope.value) return SCOPE_BAR.currentFileAttachedTitle
  return SCOPE_BAR.currentFileTitle
})

async function attachCurrentFileToScope() {
  const path = editor.activeFilePath
  if (!path || chat.fileScope.some(item => item.path === path)) return
  const hadScope = chat.fileScope.length > 0
  const previousScope = chat.fileScope.map(item => ({ ...item }))
  const previousSelectionId = chat.contextSelectionId
  chat.addFileScope([{ path, source: 'workspace', kind: 'file', label: baseName(path) }])
  if (!await refreshContextSelection(hadScope)) {
    chat.replaceFileScope(previousScope, previousSelectionId)
  }
}

async function pickWorkspaceScope() {
  workspaceScopeCheckedKeys.value = chat.fileScope
    .filter(file => file.source === 'workspace')
    .map(file => file.path)
  workspaceScopeDialogVisible.value = true
}

function handleWorkspaceScopeCheckedKeys(keys: Array<string | number>) {
  workspaceScopeCheckedKeys.value = keys.map(String)
}


async function confirmWorkspaceScope() {
  // 级联模式下勾选键可能包含目录节点，仅保留文件路径
  const checkedFiles = workspaceScopeCheckedKeys.value.filter(path => {
    const node = findTreeNode(path, editor.fileTree)
    return node?.type === 'file'
  })
  // AGENTS.md 由主进程自动注入（agent-instructions 插件的工作区指令基线），不重复计入用户上下文
  const filePaths = [...new Set(checkedFiles)].filter(path => path !== WORKSPACE_INSTRUCTIONS_FILE)
  // "确认选择"为全量替换语义：先移除未勾选的 workspace 来源条目（锁定项与 external 附件不受影响），
  // 否则取消勾选的文件仍作为 AI 上下文发送，与对话框的勾选集合呈现矛盾
  const previousScope = chat.fileScope.map(item => ({ ...item }))
  const previousSelectionId = chat.contextSelectionId
  const selected = new Set(filePaths)
  for (const item of [...chat.fileScope]) {
    if (item.source === 'workspace' && !selected.has(item.path)) chat.removeFileScope(item.path)
  }
  chat.addFileScope(filePaths.map(path => ({
    path,
    source: 'workspace' as const,
    kind: 'file' as const,
    label: baseName(path),
  })))
  if (filePaths.length === 0) {
    chat.setContextSelectionId(undefined)
    workspaceScopeDialogVisible.value = false
    return
  }
  try {
    const prepared = await window.inkmind.workspace.prepareContextSelection({ paths: chat.fileScope.map(file => file.path) })
    chat.setContextSelectionId(prepared.selectionId)
    workspaceScopeDialogVisible.value = false
  } catch (error) {
    // 授权失败：把 chip 行与票据还原成打开对话框前的快照（含会话选择票据），
    // 不把「界面已改、授权未生效」的半应用状态留给用户
    chat.replaceFileScope(previousScope, previousSelectionId)
    message.error(`文件范围授权失败：${describeThrown(error)}`)
  }
}

/** 移除对话上下文文件 */
function handleRemoveScope(path: string) {
  chat.removeFileScope(path)
}

async function pickExternalScope() {
  try {
    const hadScope = chat.fileScope.length > 0
    const previousScope = [...chat.fileScope]
    const previousSelectionId = chat.contextSelectionId
    // 单文件口径：挂载的是「一份参考稿」。选目录会静默递归收编整棵子树，
    // 多选让「一次加几份参考」变得不可预期——要多份就多点几次，逐个加进上下文。
    // 由此 depth_exceed / count_exceed 在本调用点不再产生（单文件无子树、无批量）
    const result = await window.inkmind.workspace.pickExternalFiles({ pick: 'file' })
    chat.addFileScope(result.files.map(path => ({ path, source: 'external' as const, kind: 'file' as const, label: baseName(path) })))
    if (result.files.length > 0) {
      // 授权失败必须回滚 chip 与票据：留下「已挂载但未授权」的半应用状态会让模型读不到文件
      if (!await refreshContextSelection(hadScope, result.selectionId)) {
        chat.replaceFileScope(previousScope, previousSelectionId)
        return
      }
    }
    if (result.skipped.some(item => item.reason === 'size_exceed')) message.warning(C().uiMessages.attachFileSkippedSizeExceed)
    if (result.skipped.some(item => item.reason === 'unreadable')) message.warning(C().uiMessages.attachFileSkippedUnreadable)
    if (result.skipped.some(item => item.reason === 'unsupported_type')) message.warning(C().uiMessages.attachFileSkippedUnsupportedType)
  } catch (error) {
    message.error(`选择外部文件失败：${describeThrown(error)}`)
  }
}

/** 外部文件夹挂载：chip 的单位就是目录，内层文件不进清单也不预注入（主进程按目录子树授权，
 *  模型按需 read）。多选由对话框承担，逐个加入同样适用。 */
async function pickExternalDirectoryScope() {
  try {
    const hadScope = chat.fileScope.length > 0
    const previousScope = [...chat.fileScope]
    const previousSelectionId = chat.contextSelectionId
    const result = await window.inkmind.workspace.pickExternalFiles({ pick: 'directories' })
    chat.addFileScope(result.directories.map(path => ({ path, source: 'external' as const, kind: 'directory' as const, label: baseName(path) })))
    if (result.directories.length > 0) {
      if (!await refreshContextSelection(hadScope, result.selectionId)) {
        chat.replaceFileScope(previousScope, previousSelectionId)
        return
      }
    }
    if (result.skipped.some(item => item.reason === 'unreadable')) message.warning(C().uiMessages.attachFolderSkippedUnreadable)
  } catch (error) {
    message.error(`选择外部文件夹失败：${describeThrown(error)}`)
  }
}

/** 挂载清单变化后刷新一次性票据：首枚挂载且选择器已返回票据时直接复用，
 *  其余情况按当前全量清单重签（票据绑定清单全量，去掉一枚 chip 也必须重签） */
async function refreshContextSelection(hadScope: boolean, selectionId?: string): Promise<boolean> {
  try {
    if (!hadScope && selectionId) {
      chat.setContextSelectionId(selectionId)
      return true
    }
    const prepared = await window.inkmind.workspace.prepareContextSelection({ paths: chat.fileScope.map(file => file.path) })
    chat.setContextSelectionId(prepared.selectionId)
    return true
  } catch (error) {
    message.error(`文件范围授权失败：${describeThrown(error)}`)
    return false
  }
}

/** 挂载 chip 的展示名：baseName（utils 单源，文件与目录同口径），完整路径进 title */

/** 删除确认分级（§一-30）：目录场景提示连带文件数（递归计数，不可恢复）；文件为单条确认 */
function countDescendantFiles(node: FileTreeNodeData): number {
  if (node.type === 'file') return 1
  return (node.children ?? []).reduce((total, child) => total + countDescendantFiles(child), 0)
}
function confirmDelete(name: string, node?: FileTreeNodeData) {
  if (node?.type === 'directory') {
    const files = countDescendantFiles(node)
    return confirm({
      title: '确认删除目录',
      content: files > 0
        ? `删除目录"${name}"将同时删除其中 ${files} 个文件，且不可恢复，确定删除吗？`
        : `确定删除空目录"${name}"吗？`,
      positiveText: '删除',
      negativeText: '取消',
    })
  }
  return confirm({ title: '确认删除', content: `确定删除"${name}"吗？删除后不可恢复。`, positiveText: '删除', negativeText: '取消' })
}
const contextMenu = useContextMenu({
  loadTree: async () => { await refreshTree() },
  // 合成根（'.'）不是树上的真实节点：写进选中态会让整棵树失去高亮
  selectPath: path => { if (path !== '.') editor.selectedPath = path },
  message: { error: message.error, warning: message.warning },
  status,
  confirmDelete,
  tree: () => editor.fileTree,
  projectKind: () => projectKind.value,
})

const {
  context: contextMenuState,
  open: openContextMenu,
  close: closeContextMenu,
  canCreateDirectory,
  createDialogVisible,
  createDialogType,
  createDialogParentPath,
  createSubmitting,
  createError,
  createDirOptions,
  createDirOptionsLoading,
  createFormatOptions,
  renameDialogVisible,
  renameSubmitting,
  renameInput,
  renameError,
  beginCreate,
  beginCreateFor,
  siblingNamesFor,
  confirmCreate,
  rename: renameEntry,
  confirmRename,
  cancelRename,
  remove: removeEntry,
  move: moveEntry,
  setChapterState,
  expandAll,
  collapseAll,
 } = contextMenu

/** Escape 宿主兜底层（Escape 仲裁栈最底）：右键菜单 → 全局搜索 → 版本对比标签，一次按键只退一层。
 *  必须在三个自绘模态框的关闭层之前注册：仲裁栈后注册者在上，兜底层若晚于模态框入栈，
 *  Esc 会先关掉模态框背后的搜索面板/版本标签，而模态框本身纹丝不动。
 *  各浮层（命令面板/画布与标签右键菜单/底部抽屉/浮窗/图画布）在栈上更高，返回 true 即短路本层；
 *  元素级焦点表面（搜索框/斜杠菜单等）自身的 Esc 处理因 preventDefault 由分发器统一让位。 */
const unregisterEscapeFallback = registerEscapeLayer(() => {
  // 树右键菜单自带瞬态层（useContextMenu 打开时注册到栈顶），此处不再代管
  if (globalSearchPanelRef.value?.isVisible()) {
    globalSearchPanelRef.value.close()
    return true
  }
  if (activeDiffVersionId.value) {
    closeActiveDiffTab()
    return true
  }
  return false
})

// 工作台内三个自绘模态框的 Esc 层（n-modal 自带的 document 监听会被宿主的仲裁分发器抢先消费）：
// 一次 Esc 只关最上面的对话框，不再误关树下/编辑器里的浮层
useEscapeClose(() => renameDialogVisible.value && !renameSubmitting.value, () => { cancelRename() })
useEscapeClose(() => workspaceScopeDialogVisible.value, () => { workspaceScopeDialogVisible.value = false })
useEscapeClose(() => replaceReportVisible.value, () => { replaceReportVisible.value = false })
useEscapeClose(() => scriptPreviewOpen.value, () => { scriptPreviewOpen.value = false })

/** 是否有模态对话框打开：宿主快捷键在模态期间一律不分发（否则 Ctrl+W 会在弹窗背后关标签、
 *  Ctrl+Shift+N 会叠出第二个新建框）。工作流抽屉虽然非模态，但它遮住半屏工作区，宿主快捷键
 *  同样不得落到不可见的目标上（与 handleGlobalKeydown 的 .workflow-studio 早退同口径）。 */
const modalDialogOpen = computed(() => Boolean(
  createDialogVisible.value
  || renameDialogVisible.value
  || workspaceScopeDialogVisible.value
  || replaceReportVisible.value
  || scriptPreviewOpen.value
  || renameBookVisible.value
  || projectWritingParamsVisible.value
  || writing.rewriteDialogOpen
  || writing.batchDialogOpen
  || coverGeneration.visible.value
  || chat.pendingImpact
  || workflow.panelOpen
))

/** 新建条目确认：条目落盘后默认选中并打开新建文件（新建即打开；目录不打开，仅刷新树） */
async function handleCreateConfirm(data: { name: string; type: 'file' | 'directory'; formatKind?: FileFormatKind }): Promise<void> {
  const createdPath = await confirmCreate(data)
  if (!createdPath) return
  // confirmCreate 已刷新树；极端时序下再刷新一次并重取，保证能选中并打开新建文件
  let node = findTreeNode(createdPath, editor.fileTree)
  if (!node) {
    await refreshTree()
    node = findTreeNode(createdPath, editor.fileTree)
  }
  if (node) await selectNode(node)
  else editor.selectedPath = createdPath
}

// ── 「复制路径」子菜单（IDEA Copy Path/Reference 同构）──
/** 子菜单可见态：hover/click/键盘三入口共用；菜单关闭时强制收起（防下次开菜单残留展开态） */
const pathSubmenuVisible = ref(false)
const scriptExportSubmenuVisible = ref(false)
/** 子菜单容器引用：mouseleave 收起前判定焦点是否仍在子树内（键盘展开后鼠标划过不得误收） */
const pathSubmenuRef = ref<HTMLElement | null>(null)
/** 主菜单贴近右缘时子菜单翻转向左展开（预估宽度真源 defaults/constants.json editor 段） */
const pathMenuFlip = ref(false)
/** 树右键菜单根：打开后焦点入菜单、键盘导航在可用项间移动 */
const contextMenuRef = ref<HTMLElement | null>(null)
/** 菜单打开前的焦点所有者：菜单关闭后归还，避免焦点落在 body 导致树快捷键（方向键/F2/Delete）全部失效 */
let contextMenuOpener: HTMLElement | null = null
watch(() => contextMenuState.value.visible, (visible, wasVisible) => {
  if (visible || !wasVisible) return
  const opener = contextMenuOpener
  contextMenuOpener = null
  if (!opener || !opener.isConnected) return
  // 只在焦点已随菜单卸载丢失时归还：点击其它控件导致的关闭由用户的新目标持有焦点
  if (document.activeElement === null || document.activeElement === document.body) opener.focus()
})

function openPathSubmenu(event: MouseEvent, node: FileTreeNodeData) {
  contextMenuOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  // 键盘触发的 contextmenu（Shift+F10/菜单键）clientX/Y 为 0：以事件源节点矩形为锚，
  // 否则菜单出现在窗口左上角、与用户当前焦点无关
  const anchorRect = (event.currentTarget instanceof HTMLElement ? event.currentTarget : event.target instanceof HTMLElement ? event.target : null)
    ?.getBoundingClientRect()
  const x = event.clientX || anchorRect?.left || 0
  const y = event.clientY || anchorRect?.bottom || 0
  openContextMenu(event, node, { x, y })
  pathSubmenuVisible.value = false
  pathMenuFlip.value = x + C().editor.treeMenuEstimatedWidth + C().editor.pathSubmenuEstimatedWidth > window.innerWidth
  void preparePathValues(node)
  // 键盘可达性：右键/菜单键打开后焦点进菜单首个可用项，方向键与 Enter 才能操作；
  // 焦点留在树上会让方向键继续移动树选中，菜单显示的动作却仍指向快照节点（两套目标）
  void nextTick(() => {
    contextMenuRef.value?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
  })
}
/** 树右键菜单的键盘导航（role=menu 契约）：↑↓/Home/End 在可用菜单项间移动，其余键交给原生按钮 */
function handleContextMenuKeydown(event: KeyboardEvent): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(contextMenuRef.value?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])
  if (items.length === 0) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLElement)
  let next: number
  if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length
  else next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length
  items[next]?.focus()
}
/** 子菜单三形态的待复制值（IDEA 复制子菜单右侧预览列同构）：相对/文件名为纯字符串同步可得，
 *  绝对路径经主进程 resolveAbsPath IPC（渲染层不持有窗口 cwd）异步落地——开菜单即预取，
 *  悬停展开时预览已就位；失败留空串（预览列缺席，title 兜底同空），复制入口的错误提示归 handleCopyPath */
const pathValues = ref<{ relative: string; absolute: string; name: string }>({ relative: '', absolute: '', name: '' })
let pathValueReqId = 0

/** 值列展示长度上限（真源 defaults/constants.json editor 段）：超出部分头部省略（……前缀），
 *  末段（文件名）恒完整保留。`|| 40` 兜底运行中窗口的陈旧常量快照（常量经启动注入，
 *  HMR 不更新）：缺键时按出厂值截断，全宽铺开的异常形态不再出现 */
const PATH_VALUE_MAX = C().editor.pathSubmenuValueMaxLength || 40
async function preparePathValues(node: FileTreeNodeData) {
  const reqId = ++pathValueReqId
  const relativePath = node.path === '.' ? '' : node.path
  pathValues.value = { relative: relativePath, absolute: '', name: relativePath ? relativePath.split('/').pop() ?? '' : '' }
  // 绝对路径对合成根（'.'）同样有意义（= 小说根目录），不得随相对路径为空跳过预取
  try {
    const result = await window.inkmind.editor.resolveAbsPath({ path: node.path })
    // 快速连开菜单时迟到响应不得覆盖新节点的预览值
    if (reqId === pathValueReqId) pathValues.value = { ...pathValues.value, absolute: result.absPath }
  } catch {
    // 预览降级为空；点击复制时 handleCopyPath 给出错误提示
  }
}

/** 鼠标离开仅在焦点不在子树内时收起：键盘展开（Enter/→）后鼠标偶然划过不得吞掉可聚焦的子菜单 */
function handlePathSubmenuMouseLeave() {
  if (pathSubmenuRef.value?.contains(document.activeElement)) return
  pathSubmenuVisible.value = false
}

/** 子菜单触发器的键盘契约（role=menuitem）：Enter/Space/→ 展开并聚焦首个子项，Esc/← 收起。
 *  展开后的子项为原生 button，Tab/Enter 原生可达（与 EditorCanvas AI 子菜单同口径） */
function handlePathSubmenuKeydown(event: KeyboardEvent) {
  if (isImeComposing(event)) return
  if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight') {
    event.preventDefault()
    pathSubmenuVisible.value = true
    void nextTick(() => pathSubmenuRef.value?.querySelector<HTMLButtonElement>('.path-submenu button')?.focus())
  } else if (event.key === 'Escape' || event.key === 'ArrowLeft') {
    if (!pathSubmenuVisible.value) return
    event.preventDefault()
    pathSubmenuVisible.value = false
  }
}

/** 复制路径三形态（IDEA 复制子菜单同构）：相对路径 = 工作空间相对 posix；
 *  绝对路径 = 主进程按窗口 cwd 解析（渲染层不持有根目录，resolveAbsPath 带 .inkmind/越界守卫）；
 *  文件名 = basename。合成根（'.'）的相对路径与文件名归一为空串，复制为无意义操作直接拦截 */
async function handleCopyPath(kind: 'relative' | 'absolute' | 'name', nodeArg?: FileTreeNodeData) {
  const node = nodeArg ?? contextMenuState.value.node
  if (!node) return
  const relativePath = node.path === '.' ? '' : node.path
  // 绝对路径优先复用开菜单时的预取值（同节点无磁盘变化）；缺失（预取失败/竞态/键盘入口）回落现场解析
  let text = ''
  if (kind === 'relative') {
    if (!relativePath) return
    text = relativePath
  } else if (kind === 'name') {
    if (!relativePath) return
    text = relativePath.split('/').pop() || relativePath
  } else {
    const cached = contextMenuState.value.node === node ? pathValues.value.absolute : ''
    if (cached) {
      text = cached
    } else {
      try {
        const result = await window.inkmind.editor.resolveAbsPath({ path: node.path })
        text = result.absPath
      } catch (error) {
        message.error(`解析路径失败：${describeThrown(error)}`)
        return
      }
    }
  }
  closeContextMenu()
  if (await copyTextToClipboard(text) === 'ok') message.success(C().uiMessages.pathCopied)
  else message.error(C().uiMessages.pathCopyFailed)
}
// 新建对话框兄弟条目清单随树与对话框父目录响应式收敛：重名即时校验输入源
// （主进程 createEntry 的 existsSync 拒绝是最终防线，本清单仅提前给出可见反馈）
const createSiblingNames = computed(() => siblingNamesFor(createDialogParentPath.value))
// Esc/X/遮罩关闭的挂起 rename Promise 结算由 useContextMenu 内的 renameDialogVisible watch 兜底（单一来源），宿主不再重复监听

/** 重命名回车提交的 IME 合成期守卫：中文输入法按 Enter 确认候选词时合成期 keydown 先行触发，
 *  无守卫会把拼音半成品作为新名称提交落盘（与 handleGlobalKeydown/ChatInput 同款双条件口径） */
function handleRenameEnter(event: Event) {
  if (isImeComposing(event as KeyboardEvent)) return
  void confirmRename()
}

// ── 次级面板/对话框的粘滞挂载门（异步化配套，白屏治理）──
// 上方 defineAsyncComponent 组件的根节点自带 v-if/n-modal show 控制，宿主再加一道门才能让
// 对应 chunk 在首帧渲染时不被请求。门在相应打开状态首次为真时置 true 并恒保持：关闭走组件
// 内部隐藏路径（关闭动画与内部状态保留），重开零加载零重建。
const stickyMounted = reactive({
  globalSearch: false,
  createEntry: false,
  articleRewrite: false,
  batchGenerate: false,
  workflow: false,
  floating: false,
  coverGenerate: false,
  renameBook: false,
  projectWritingParams: false,
})
watch(
  [createDialogVisible, () => writing.rewriteDialogOpen, () => writing.batchDialogOpen, () => workflow.panelOpen, () => floating.open, () => coverGeneration.visible.value, renameBookVisible, projectWritingParamsVisible],
  ([createEntry, articleRewrite, batchGenerate, workflowOpen, floatingOpen, coverGenerate, renameBook, projectWritingParams]) => {
    if (createEntry) stickyMounted.createEntry = true
    if (articleRewrite) stickyMounted.articleRewrite = true
    if (batchGenerate) stickyMounted.batchGenerate = true
    if (workflowOpen) stickyMounted.workflow = true
    if (floatingOpen) stickyMounted.floating = true
    if (coverGenerate) stickyMounted.coverGenerate = true
    if (renameBook) stickyMounted.renameBook = true
    if (projectWritingParams) stickyMounted.projectWritingParams = true
  },
  { immediate: true }
)
// 首次 Ctrl+Shift+F/R 到达时全局搜索面板 chunk 尚在加载（globalSearchPanelRef 为空）：
// 打开请求挂起，组件实例就绪（ref 赋值）即消费，首个快捷键不丢
let pendingGlobalSearch: { mode: 'find' | 'replace'; prefill?: string } | null = null
watch(globalSearchPanelRef, panel => {
  if (!panel || !pendingGlobalSearch) return
  panel.open(pendingGlobalSearch.mode, pendingGlobalSearch.prefill)
  pendingGlobalSearch = null
})

/** 重命名入口：成功后把已打开标签迁移到新路径 */
async function handleRenameEntry() {
  const node = contextMenuState.value.node
  const oldPath = node?.path
  // 锁定守卫与右键菜单的置灰同口径：键盘 F2 绕不过菜单的 disabled（后端另有一道执法）
  if (oldPath && status.isLocked(oldPath)) {
    message.warning('已锁定，请先解除锁定')
    return
  }
  // 在途保存守卫：同 handleFileMove（旧路径复活 + saving 卡死竞态）
  if (oldPath && hasSavingTabUnder(oldPath)) {
    message.warning(saveBusyMessage('重命名'))
    return
  }
  if (oldPath && !(await flushPendingSavesUnder(oldPath))) {
    message.warning('文件保存失败，已取消重命名')
    return
  }
  // node 缺失兜底为文件语义：重命名菜单由节点存在门控（canRenameEntry），node 为 null 属异常态，
  // 此时 oldPath 亦为空、被上方守卫统一拒绝，不会发生目录迁移
  const isDirectory = node?.type === 'directory'
  // 对话框打开期间防抖保存可能起跑：暂停子树排程，取消/失败时恢复（成功由 remapOpenedTab 重排）
  const resumeSaves = oldPath ? pauseSavesUnder(oldPath) : () => undefined
  if (oldPath) remappingPaths.add(oldPath)
  const nextPath = await renameEntry()
  if (oldPath && nextPath) {
    remapOpenedTab(oldPath, nextPath, isDirectory)
    remappingPaths.delete(oldPath)
    remapClipboardEntry(oldPath, nextPath)
  } else {
    if (oldPath) remappingPaths.delete(oldPath)
    resumeSaves()
  }
}

/** 删除入口：成功后关闭目标路径（目录时含其下所有文件）的标签并清理待保存队列 */
async function handleRemoveEntry() {
  const removedPath = contextMenuState.value.node?.path
  // 锁定守卫与右键菜单的置灰同口径：键盘 Delete 绕不过菜单的 disabled（后端另有一道执法）
  if (removedPath && status.isLocked(removedPath)) {
    message.warning('已锁定，请先解除锁定')
    return
  }
  // 在途保存守卫：删除后在途 writeFile 会在已删除路径复活文件（同 handleFileMove 竞态口径）
  if (removedPath && hasSavingTabUnder(removedPath)) {
    message.warning(saveBusyMessage('删除'))
    return
  }
  // 确认框打开期间防抖保存可能起跑：暂停子树排程，取消/失败时恢复（成功路径随后关闭标签并清定时器）
  const resumeSaves = removedPath ? pauseSavesUnder(removedPath) : () => undefined
  const removed = await removeEntry()
  if (!removed || !removedPath) {
    resumeSaves()
    return
  }
  // 树剪贴板条目失效：删除目标（目录含子树）命中剪切/复制路径时，残留条目粘贴必报错
  invalidateClipboardUnder(removedPath)
  for (const tab of [...editor.tabs]) {
    if (tab.path === removedPath || tab.path.startsWith(`${removedPath}/`)) {
      saveTimers.clear(tab.id)
      editor.closeTab(tab.id)
    }
  }
}
// 重命名对话框 teleport 到 body，对话框内点击（聚焦输入框/点按钮）会冒泡到 document：若照常 close()
// 会在重命名进行中途 dismiss 树菜单——菜单应由 rename() 完成/取消后的后续点击或 Escape 统一收尾。
// 对话框打开期间跳过；遮罩/关闭钮路径 naive 先同步置 renameDialogVisible=false，本监听随后照常 close()
const closeContextMenuOnDocumentClick = () => {
  if (renameDialogVisible.value) return
  closeContextMenu()
}
/** 滚动/视口变化收口（与 document click 同级的浮层失效判据） */
const closeContextMenuOnViewportChange = () => {
  if (contextMenuState.value.visible) closeContextMenu()
}

function handleExpandAll() {
  if (contextMenuState.value.node) {
    expandAll(contextMenuState.value.node)
  }
  closeContextMenu()
}

function handleCollapseAll() {
  if (contextMenuState.value.node) {
    collapseAll(contextMenuState.value.node)
  }
  closeContextMenu()
}

/** 章节锁定菜单项的实时锁定态：判定源为 status store 而非菜单快照 node.status——菜单打开后
 *  锁定态可能已被其它入口（浮窗/右键重开、AI 直写、状态栏）改写，快照判定会让图标/文字
 *  与 toggleChapterLock 的实际切换方向脱节（图标显示锁定、点击却执行锁定） */
const contextMenuChapterLocked = computed(() => {
  const node = contextMenuState.value.node
  return node !== null && status.isLocked(node.path)
})

function toggleChapterLock() {
  const node = contextMenuState.value.node
  if (!node) return
  void setChapterState(contextMenuChapterLocked.value ? 'unlocked' : 'locked')
}

/** agent 事件三路分流（批量→浮窗→右侧对话）的单一实现：批量任务的事件由主进程直接写文件、
 * 失败通知由 writing store 聚合，一律不进对话面（isBatchTask 含最近一次批量任务归档——
 * settled 帧先于 AGENT_DONE 到达并复位 batchTaskId，仅比对当前值会放行迟到事件泄漏进面板）。
 * 返回是否已分流（false = 批量任务，调用方须跳过其后的全局副作用，如任务条进度计入） */
function routeAgentEvent(taskId: string, floatingFn: () => void, chatFn: () => void): boolean {
  if (writing.isBatchTask(taskId)) return false
  if (floating.isFloatingTask(taskId) || floating.adoptPendingTask(taskId)) floatingFn()
  else chatFn()
  return true
}

function handleTextDelta(payload: TextDeltaPayload) {
  // 批量任务 delta 由主进程直接写文件，不进右侧面板（批量内容灌入当前对话属上下文污染），
  // 也不计入全局任务条进度（routeAgentEvent 返回 false 即早退，与原批量守卫行为一致）
  if (!routeAgentEvent(payload.taskId,
    () => floating.appendDelta(payload),
    () => chat.appendDelta(payload.delta, payload.taskId))) return
  // 进度字数计入全局任务条（不分归属面）：cumulativeOffset 为累计值，经 noteChars 覆盖写入
  agentEvents.noteChars(payload.cumulativeOffset)
}

function handleReasoning(payload: ReasoningPayload) {
  // 打字机任务的 reasoning 不进右侧面板：其 taskId 无 chat 消息，条目会滞留 streamBuffers
  // 直到 newSession/switchAgent 才被清理（主进程 runChat 仅对打字机隔离 TEXT_DELTA 通道，
  // reasoning/tool 事件照常转发）——与 handleAgentDone/onContextUsage 的既有守卫对齐
  routeAgentEvent(payload.taskId,
    () => floating.appendReasoning(payload),
    () => chat.appendReasoning(payload))
}

function handleToolEvent(payload: ToolEventPayload) {
  if (!routeAgentEvent(payload.taskId,
    () => floating.appendToolEvent(payload),
    () => chat.appendToolEvent(payload))) return
  if (payload.phase === 'start') agentEvents.noteToolStart(payload.tool, payload.callId)
  else if (payload.phase === 'end') agentEvents.noteToolEnd(payload.tool, payload.callId)
}

function handleAgentError(payload: AgentErrorPayload) {
  // 批量失败通知由 writing store 聚合（含失败计数文案），批量守卫在 routeAgentEvent 内，此处不重复弹
  let settled = false
  routeAgentEvent(payload.taskId,
    () => { settled = floating.markStreamingError(payload.error.message, payload.taskId) },
    () => { settled = chat.markStreamingError(payload.error.message, payload.taskId) })
  if (settled) notify(APP_NAME, `AI 任务失败：${payload.error.message}`)
}

async function handleFileChange(payload: FileChangePayload) {
  // 同 taskId 可能有多段助手消息（steer 插话按生效点把一轮拆成完成段 + 在制续段）：
  // 取最后一条——落盘徽章归属在制续段（写入发生在插话生效之后）
  let chatMessage: (typeof chat.messages)[number] | undefined
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const item = chat.messages[i]
    if ((payload.taskId && item.taskId === payload.taskId)
      || (payload.restoredFromVersionId && item.fileChanges?.some(change => change.versionId === payload.restoredFromVersionId))) {
      chatMessage = item
      break
    }
  }
  if (chatMessage) {
    const existing = chatMessage.fileChanges ?? []
    const index = existing.findIndex(item => item.versionId === payload.versionId)
    if (index !== -1) existing[index] = payload
    else existing.push(payload)
    chatMessage.fileChanges = existing
    // 就地回填 fileChanges 不改变消息数组长度，必须显式标脏才会落盘转录
    chat.markTranscriptDirty()
  }
  else if (payload.restoredFromVersionId) floating.appendRollbackChange(payload.restoredFromVersionId, payload)
  else if (payload.taskId) {
    floating.adoptPendingTask(payload.taskId)
    floating.attachFileChange(payload.taskId, payload)
  }
  versionRevision.value += 1
  scheduleTreeRefresh()
  const tab = fileTabForPath(payload.filePath)
  if (!tab) return
  const saveState = editor.editorContents[tab.id]?.saveState || 'clean'
  // 本视图保存进行中：watcher 的 file-change 是本窗口落盘的自回声，磁盘内容即本视图内容，
  // 误判分叉会弹「磁盘内容已被更新」假横幅（保存窗口与 watcher 时序竞态）；静默跳过，
  // saved 之后的迟到事件由下方内容相等分支吞掉，双保险
  if (saveState === 'saving') return
  if (saveState === 'dirty') {
    // 磁盘已被外部/AI 更新而本视图持有未保存修改：早退保护用户输入属有意取舍，
    // 但必须给用户可见告知——否则编辑器与磁盘静默分叉，下一次防抖自动保存会以旧缓冲覆盖磁盘新内容。
    // 按 path 去重防刷屏（树刷新/批量落盘会对同一文件反复推送 file-change）
    // §一-34：改为常驻横幅驱动，不再弹一次性 toast
    // 横幅已置位的重复事件直接跳过：下方的自写回读是全文 IO，树刷新/批量落盘对同一文件
    // 反复推送时每个事件都回读一遍是纯浪费（分叉结论不会再变）
    if (diskDivergencePaths.has(tab.path)) return
    // 迟到自回声兜底：回声事件正常在 'saving' 窗口豁免；快盘+输入竞态下事件可迟落到
    // 下一 dirty 窗口——磁盘内容若命中本视图任一近期自写内容（或等于当前缓冲）即自回声，
    // 静默跳过；不等则是真实外部/AI 写入，照常横幅。记忆保留，连续保存的多条回声不互相覆盖。
    if (lastSelfWriteContents.has(payload.filePath)) {
      try {
        const disk = await window.inkmind.editor.readFile(payload.filePath)
        if (disk.content === editor.editorContents[tab.id]?.content || isSelfWriteContent(payload.filePath, disk.content)) {
          // 磁盘是自写回声（可能比当前缓冲旧）：把 CAS 基准对齐即时磁盘事实，下一次保存不会拿更旧基准撞冲突
          editor.setTabDiskContent(tab.id, disk.content)
          return
        }
      } catch { /* 回读失败不吞真实分叉：落入横幅分支 */ }
    }
    diskDivergencePaths.add(tab.path)
    return
  }
  const sequence = (fileChangeReadSequences.get(payload.filePath) ?? 0) + 1
  fileChangeReadSequences.set(payload.filePath, sequence)
  diskDivergencePaths.delete(payload.filePath)
  try {
    const result = await window.inkmind.editor.readFile(payload.filePath)
    if (sequence !== fileChangeReadSequences.get(payload.filePath) || !editor.tabs.some(item => item.id === tab.id)
      || ['dirty', 'saving'].includes(editor.editorContents[tab.id]?.saveState || 'clean')) return
    // 回读内容与内存一致（本视图自身保存触发的版本事件回读）：跳过重置，
    // 否则 setTabContent(markDirty=false) 把 saved 打回 clean，保存指示灯被自己的保存事件抹掉。
    // 基准仍须对齐磁盘事实（外部同内容重写/全局替换回写后基准可能落后）。
    if (result.content === editor.editorContents[tab.id]?.content) {
      editor.setTabDiskContent(tab.id, result.content)
      return
    }
    editor.setTabContent(tab.id, result.content, false)
    // 外部/AI 落盘的回读即新的磁盘事实（写前比较的基准随之更新）
    editor.setTabDiskContent(tab.id, result.content)
    // AI 落盘内容回读：正 delta 不计入用户当日码字
    syncWordCountBaseline(tab.path, result.content)
  } catch (error) { console.warn('[版本历史] 文件变更回读失败', payload.filePath, error) }
}

/**
 * 目录监听（fs.watch）事件：外部编辑器、脚本或其它进程直接改盘时，打开中的文件也要尽量同步。
 *
 * 与 AGENT_FILE_CHANGE 的分工：那条是产品写入车道（AI/版本回滚）的强事件，带 versionId；
 * 本入口只做「磁盘事实 → 打开标签」的收敛，AI 写入同样会触发 watcher，两条路径内容相等时互相抵消。
 * 三条纪律：
 * 1. 干净标签：直接采用磁盘内容（连同磁盘基准、字数基线一起更新），用户无感；
 * 2. 脏标签/保存中：绝不覆盖用户输入；磁盘相对「最后已知磁盘内容」确实变了才亮分叉横幅；
 * 3. 每次回读带序号：并发事件迟到的旧读不得覆盖新内容。
 */
function handleExternalTreeChanged(payload: { changedPaths?: string[] }): void {
  // 树结构（新增/删除/改名）与内容同步共用同一批事件：树刷新仍然统一走防抖
  scheduleTreeRefresh()
  for (const path of payload.changedPaths ?? []) {
    if (typeof path === 'string' && path) pendingTreeChangePaths.add(path)
  }
  window.clearTimeout(treeChangeSyncTimer)
  treeChangeSyncTimer = window.setTimeout(() => {
    treeChangeSyncTimer = undefined
    const paths = [...pendingTreeChangePaths]
    pendingTreeChangePaths.clear()
    if (paths.length > 0) void syncOpenTabsFromDisk(paths)
  }, C().editor.treeRefreshDebounceMs)
}

/** 把一批磁盘变更路径收敛到已打开的文本标签（干净→覆盖；脏→仅分叉提示；原路径不存在→自动关闭） */
async function syncOpenTabsFromDisk(paths: string[]): Promise<void> {
  for (const path of paths) {
    // 用户主动重命名/移动在途：旧路径已从磁盘消失，但标签即将由 remapOpenedTab 迁移，
    // 此时按缺失关闭旧标签会吞掉迁移目标（remappingPaths 与 reconcile 同为源路径保护）
    if (isRemappingPath(path)) continue
    // 图片标签：重挂预览组件重读磁盘（没有可写缓冲，也不需要分叉裁决）
    if (editor.tabs.some(tab => tab.kind === 'image' && tab.path === path)) {
      imageRevisions[path] = (imageRevisions[path] ?? 0) + 1
      continue
    }
    // 三种图画布（.mind/.tl/.rel）自带走盘与热刷新（画布状态、CAS 戳与撤销历史都在组件内），
    // 这里只同步普通文本标签；否则外部回读会把画布状态当成源码重灌，丢掉撤销历史。
    if (isCharacterGraphFileName(path) || isOutlineGraphFormat(path)) continue
    const tab = fileTabForPath(path)
    if (!tab) continue
    const state = editor.editorContents[tab.id]?.saveState ?? 'clean'
    // 本窗口在途保存：watcher 事件是自回声，保存回执会同步基准
    if (state === 'saving') continue
    const sequence = (fileChangeReadSequences.get(path) ?? 0) + 1
    fileChangeReadSequences.set(path, sequence)
    let result: { content: string }
    try {
      result = await window.inkmind.editor.readFile(path)
    } catch (error) {
      // 原路径已不存在（AI/外部删除或移动）：自动关闭旧标签，不保留失效缓冲
      if (isMissingFileError(error)) {
        const stale = fileTabForPath(path)
        if (stale) closeStaleTab(stale.id, stale.path, editor.editorContents[stale.id]?.saveState === 'dirty')
      }
      continue
    }
    const liveTab = fileTabForPath(path)
    if (!liveTab || sequence !== fileChangeReadSequences.get(path)) continue
    const latestState = editor.editorContents[liveTab.id]?.saveState ?? 'clean'
    if (latestState === 'saving') continue
    const current = editor.editorContents[liveTab.id]?.content ?? ''
    if (latestState === 'dirty') {
      const knownDisk = editor.tabDiskContent(liveTab.id)
      // 磁盘未变（触摸/属性事件）、等于用户当前缓冲、或命中本视图近期自写内容：不构成分叉
      if (knownDisk === result.content || current === result.content || isSelfWriteContent(path, result.content)) {
        if (current === result.content || isSelfWriteContent(path, result.content)) editor.setTabDiskContent(liveTab.id, result.content)
        continue
      }
      diskDivergencePaths.add(path)
      continue
    }
    // 干净标签：磁盘即权威，直接替换展示内容（外部编辑器/脚本/AI 都已落盘）
    if (result.content === current) {
      editor.setTabDiskContent(liveTab.id, result.content)
      // 内容一致：保留自写记忆，迟到回声仍可判别；真正外部改写的分支才清空
      diskDivergencePaths.delete(path)
      continue
    }
    editor.setTabContent(liveTab.id, result.content, false)
    editor.setTabDiskContent(liveTab.id, result.content)
    // 程序化同步：外部内容不计入用户当日码字
    syncWordCountBaseline(path, result.content)
    clearSelfWrite(path)
    diskDivergencePaths.delete(path)
  }
}

function handleSubSessionEvent(payload: SubSessionEventPayload) {
  // 与 handleReasoning/handleToolEvent/handleAgentDone/onContextUsage 同口径：
  // 批量 taskId 无 chat 消息，子会话条目会滞留 streamBuffers 直到 newSession/switchAgent 才被清理
  routeAgentEvent(payload.taskId,
    () => floating.appendSubSessionEvent(payload),
    () => chat.appendSubSessionEvent(payload))
}

// 面板在途任务快照（isOwnTask 归属比对用）：仅记录最近一次非空 activeTaskId，
// 终态归零后快照仍可供迟到谓词读取
let panelTaskSnapshot: string | null = null
watch(() => chat.activeTaskId, taskId => { if (taskId) panelTaskSnapshot = taskId }, { immediate: true })
/** 浮窗任务快照（同款理由）：浮窗在 onTaskSettled 里把 activeTaskId 归零，
 *  isOwnTask 谓词在终态回调之后才被桥接层读取，只能按快照判归属。
 *  不纳入浮窗会让任务条（字数/工具计数对浮窗任务同样记账）在浮窗任务结束后永不归零，
 *  下一次任务在首个事件到达前显示上一次的工具数与当前工具。 */
let floatingTaskSnapshot: string | null = null
watch(() => floating.activeTaskId, taskId => { if (taskId) floatingTaskSnapshot = taskId }, { immediate: true })

const agentEvents = useAgentEvents({
  // 进度归零归属过滤（useAgentEvents isOwnTask 契约）：仅右侧面板在途任务的终态清零进度，
  // 批量/浮窗任务完成不误伤面板在途任务的进度显示。
  // 归属用快照而非 chat.activeTaskId 现值：markStreamingDone 在 onDone 回调同步段即把
  // activeTaskId 归零，桥接层 finally 读谓词时现值已 null，会把「本任务终态」误判为他任务
  // 导致面板进度永不归零（与 GlobalAssistantPanel 注入同款快照口径）
  isOwnTask: taskId => taskId === panelTaskSnapshot || taskId === floatingTaskSnapshot,
  onTreeChanged: scheduleTreeRefresh,
  onTextDelta: handleTextDelta,
  onReasoning: handleReasoning,
  onToolEvent: handleToolEvent,
  onDone: payload => { void handleAgentDone(payload) },
  onError: handleAgentError,
  onContextUsage: payload => {
    if (writing.isBatchTask(payload.taskId)) return
    if (floating.isFloatingTask(payload.taskId) || floating.adoptPendingTask(payload.taskId)) { if (floating.ownsRunningTask) floating.setContextUsage(payload); return }
    chat.setContextUsage(payload)
  },
  onFileChange: payload => { void handleFileChange(payload) },
  onSubSessionEvent: handleSubSessionEvent,
  onCompaction: payload => chat.appendCompaction(payload),
  onPendingDelivered: chat.onPendingDelivered,
  onPendingCancelled: chat.onPendingCancelled,
  onSessionPruned: () => message.info(C().uiMessages.sessionPruned),
})
const aiProgressText = agentEvents.aiProgressText

/** Escape 分发器解绑（窗口挂载期绑定一次，卸载期释放） */
let unbindEscapeDispatcher: (() => void) | null = null

/** 焦点是否落在可编辑表面（CodeMirror/输入框/可编辑区）：文本类快捷键先让位给该表面的原生行为 */
function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && Boolean(target.closest('.cm-editor') || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
}

/** 文本录入表面（不含 CodeMirror 编辑区）：聊天/搜索/重命名等输入框里，
 *  文件变更类全局快捷键应让位给该表面，不得在用户打字时新建文件或切走焦点。 */
function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('.cm-editor')) return false
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
}

/** 全局搜索快捷键是否应让位给当前焦点表面：只挡真正的文本输入（含文件内查找框），
 *  CodeMirror 编辑区与全局搜索面板自身除外（前者由 CM keymap 管 Ctrl+F/R，Shift 变体归宿主；
 *  后者已打开时按 Ctrl+Shift+F/R 应在 find/replace 间切换）。 */
function yieldsGlobalSearchShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('.cm-editor') || target.closest('.global-search-panel')) return false
  return Boolean(target.closest('.ink-search-panel') || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
}

function handleGlobalKeydown(event: KeyboardEvent) {
  // 中文 IME 组合期守卫（与 useTreeSearch/CommandPalette/CreateEntryDialog 同款）：
  // 组合期的 Esc 取消候选词、字母键上屏候选，不得触发关面板/快捷键
  if (isImeComposing(event)) return
  // 模态打开期间宿主快捷键一律不分发：焦点在 n-modal 内时（新建/重命名/全书改名/确认框等），
  // Ctrl+W / Ctrl+Tab / Ctrl+Shift+N 会改动模态背后的标签与新建目标，等于越过模态改状态。
  // 判据用「事件目标位于模态子树」而不是逐个对话框开关：新增对话框无需再补一处早退
  const eventTarget = event.target instanceof Element ? event.target : null
  if (eventTarget?.closest('.n-modal-container, .n-dialog, .n-drawer, .workflow-studio')) return
  // 替换飞行期间遮罩互斥扩展到键盘：Ctrl+S/B/P 等宿主快捷键照常分发会与 flush/回写编排竞争
  // （手动保存置 saving 后 flush 循环剔除该文件静默降级替换；setTabContent 回写可能与在途保存互相覆盖）
  if (replaceOverlay.value) return
  // 命令面板打开期间宿主不再分发快捷键：palette 自身的 document 级监听已处理导航/关闭，
  // 宿主再响应会在模态背后打开 GlobalSearchPanel 等越层行为。
  if (commandPaletteVisible.value) return
  // 模态对话框打开期间同理：快捷键不得穿透到弹窗背后（Esc 由独立的仲裁分发器处理）
  if (modalDialogOpen.value) return
  const modifier = event.ctrlKey || event.metaKey
  const key = event.key.toLocaleLowerCase()
  // Ctrl+Shift+F / Ctrl+Shift+R: 在工作空间中查找/替换（IDEA 键位，全局分发优先于编辑器内 keymap）。
  // 与 Ctrl+F/R 同一让位口径：焦点在可编辑表面时交给该表面自己的搜索；唯一例外是全局搜索面板
  // 自身（已打开时按 Ctrl+Shift+F/R 应在 find/replace 间切换，而不是被输入框吞掉）。
  if (modifier && event.shiftKey && (key === 'f' || key === 'r')) {
    if (yieldsGlobalSearchShortcut(event.target)) return
    event.preventDefault()
    openGlobalSearch(key === 'f' ? 'find' : 'replace')
    return
  }
  // Ctrl+F / Ctrl+R: 当前文件查找/替换。编辑器聚焦时 CM6 searchKeymap 已处理（事件仍冒泡至 document，
  // 以 .cm-editor 命中判定跳过，避免二次触发打断面板内输入）；此处兜底焦点在树/标签页/其他区域的场景。
  // 焦点在 input/textarea/contenteditable（聊天、树过滤框、搜索面板）时放行浏览器默认，不劫持
  if (modifier && !event.shiftKey && (key === 'f' || key === 'r')) {
    if (isEditableTarget(event.target)) return
    // 没有任何打开的文件：查找无处可开，但不可用必须可感知（命令入口同款提示口径），
    // 静默 return 会被当成按键失灵
    if (!editor.tabs.length) {
      event.preventDefault()
      message.info(C().uiMessages.editorFindNoOpenTab)
      return
    }
    event.preventDefault()
    if (!editorCanvasRef.value?.openSearch(key === 'r')) message.info(C().uiMessages.editorFindUnavailableInView)
    return
  }
  // Ctrl+Shift+C（IDEA 键位）：焦点在树节点时复制绝对路径；目标非节点让位浏览器默认
  if (modifier && event.shiftKey && key === 'c') {
    const node = nodeFromKeyEvent(event)
    if (node && !node.virtual) {
      event.preventDefault()
      void handleCopyPath('absolute', node)
      return
    }
  }
  // 树剪贴板快捷键（IDEA 键位）：事件目标为树节点才接管，
  // 避免劫持编辑器/聊天输入框/树搜索框的复制粘贴（目标非节点时 nodeFromKeyEvent 返回 null）
  if (modifier && !event.shiftKey && (key === 'c' || key === 'x' || key === 'v')) {
    const node = nodeFromKeyEvent(event)
    if (node) {
      if (key === 'c' || key === 'x' || clipboardEntry.value) {
        event.preventDefault()
        if (key === 'c') handleCopyEntry(node)
        else if (key === 'x') handleCutEntry(node)
        else void handlePasteEntry(node)
      }
      // Ctrl+V 且树内剪贴板为空时放行浏览器默认：paste 事件接管系统剪贴板里的外部文件
      return
    }
  }
  // F2 重命名 / Delete 删除（IDEA 键位）：事件目标为树节点时生效
  if (event.key === 'F2' || event.key === 'Delete') {
    const node = nodeFromKeyEvent(event)
    if (node && !node.virtual) {
      event.preventDefault()
      contextMenuState.value = { visible: false, x: 0, y: 0, node }
      if (event.key === 'F2') void handleRenameEntry()
      else void handleRemoveEntry()
      return
    }
  }
  // Ctrl+Shift+N: new file in 正文/剧本正文 (CommandPalette-advertised shortcut)
  if (modifier && event.shiftKey && key === 'n') {
    // 输入域让位必须在 preventDefault 之前：先吞键再 return 会让输入框里的快捷键静默失效
    if (isTextEntryTarget(event.target)) return
    event.preventDefault()
    if (!beginCreateFor('file', bodyDir.value)) {
      message.warning(isScreenplayProject.value ? `未找到剧本目录（${SCREENPLAY_BODY_DIR}），请在文件树中右键新建。` : C().uiMessages.editorBodyDirMissing)
    }
    return
  }
  // Ctrl+Shift+B: 切换侧栏（VS Code 键位；Ctrl+B 让位给编辑器内加粗，见 EditorCanvas inkFormatKeymap）
  if (modifier && event.shiftKey && key === 'b') {
    if (isTextEntryTarget(event.target)) return
    event.preventDefault()
    sidebarOpen.value = !sidebarOpen.value
    return
  }
  // Ctrl+Alt+V: 展开/折叠版本历史底栏（与底栏折叠按钮同一编排；版本历史是底栏唯一的页签）
  if (modifier && event.altKey && (key === 'v' || event.code === 'KeyV')) {
    event.preventDefault()
    toggleTimeline()
    return
  }
  // Ctrl+Shift+V: 切换 Markdown 编辑/预览（VS Code 键位；与命令面板 toggle-preview 共用编排）。
  // Chromium 该键位同为「粘贴为纯文本」，是编辑器/聊天输入框/树搜索框等可编辑域的合法快捷键：
  // 目标命中即放行浏览器默认（与 Ctrl+F/R 分支同款排除口径），否则粘贴失效且预览态被意外翻转
  if (modifier && event.shiftKey && key === 'v') {
    const target = event.target as HTMLElement | null
    if (target && (target.closest('.cm-editor') || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    event.preventDefault()
    togglePreview()
    return
  }
  // Ctrl+J: toggle right panel
  if (modifier && !event.shiftKey && key === 'j') {
    event.preventDefault()
    panelOpen.value = !panelOpen.value
    return
  }
  // Ctrl+Shift+J: toggle floating assistant（与 Ctrl+J 右侧面板同族键位，加 Shift 区分）
  if (modifier && event.shiftKey && key === 'j') {
    event.preventDefault()
    handleFloatingToggle()
    return
  }
  // Ctrl+P: quick open (handled by command palette)
  if (modifier && !event.shiftKey && key === 'p') {
    event.preventDefault()
    openPalette('files')
    return
  }
  // Ctrl+Shift+P: command palette
  if (modifier && event.shiftKey && key === 'p') {
    event.preventDefault()
    openPalette('commands')
    return
  }
  // Ctrl+S: save
  if (modifier && !event.shiftKey && key === 's') {
    event.preventDefault()
    saveActiveOrDiff()
    return
  }
  // Ctrl+Shift+T: toggle theme
  if (modifier && event.shiftKey && key === 't') {
    event.preventDefault()
    toggleTheme()
    return
  }
  // 原生菜单保留这两个键位给编辑器关闭当前/所有标签。
  if (modifier && key === 'w') {
    event.preventDefault()
    if (event.shiftKey) {
      closeAllTabs()
    } else if (activeTab.value) {
      closeTab(activeTab.value.id)
    }
    return
  }
  // Ctrl+Tab / Ctrl+Shift+Tab: next/prev tab
  if (modifier && key === 'tab') {
    event.preventDefault()
    const tabs = editor.tabs
    if (tabs.length === 0) return
    const idx = tabs.findIndex(t => t.id === editor.activeTabId)
    // activeTabId 缺失时 idx=-1：以 0 为基再偏移取模（否则 Ctrl+Shift+Tab 跳到倒数第二个标签）；
    // selectTab 为单一入口，切换同时复位 previewMarkdown/selection
    const base = idx === -1 ? 0 : idx
    const target = event.shiftKey
      ? tabs[(base - 1 + tabs.length) % tabs.length]
      : tabs[(base + 1) % tabs.length]
    selectTab(target.id)
    return
  }
  // Ctrl+= / Ctrl+-: font zoom（'+'/'_' 为 Shift 形态别名：标准布局 Ctrl+加号与数字键盘加号 event.key 均为 '+'；
  // Shift 形态（Ctrl+Shift+= / Ctrl+Shift+-）经别名一并受理，与浏览器缩放键位习惯一致）
  if (modifier && (key === '=' || key === '+' || key === '-' || key === '_')) {
    event.preventDefault()
    const delta = key === '=' || key === '+' ? 1 : -1
    fontSizeStore.step('editor', delta)
    flashFontSizeHud('editor')
    return
  }
  // Ctrl+0: reset font zoom
  if (modifier && key === '0') {
    event.preventDefault()
    fontSizeStore.resetArea('editor')
    flashFontSizeHud('editor')
    return
  }
  // Escape 由仲裁栈统一分发（escape-layers：一次按键只退栈顶实际可关的一层）；
  // 本函数的其余分支继续服务其它快捷键
}

// ── Command Palette Handlers ──
/** 打开全书改名对话框：旧名预填当前编辑区选中文本（实体名场景），
 *  无选区/超长（超过改名长度上限）/含换行的多行选区不预填，留空手填 */
function openRenameBook() {
  const selected = selection.value?.text.trim() ?? ''
  renameBookOldName.value = selected && !selected.includes('\n') && selected.length <= C().rename.maxNameLength
    ? selected
    : ''
  renameBookVisible.value = true
}

/** 大纲图节点「对 AI 下指令」：把指向该节点的提示预填进右侧对话输入框并展开面板；
 *  AI 走现有 write 车道整篇改写文件，图编辑器经文件监听热刷新 */
function handleOutlineAskAi(prompt: string): void {
  chat.requestPrefill(prompt)
  panelOpen.value = true
}

/** 时间轴章号徽标点击：按章号索引路径打开对应章纲/正文文件；文件树暂无该节点（外部新增）时刷新一次再试 */
async function handleOpenChapter(path: string): Promise<void> {
  let node = findTreeNode(path, editor.fileTree)
  if (!node) {
    await refreshTree()
    node = findTreeNode(path, editor.fileTree)
  }
  if (node) await selectNode(node)
}

/** 切换 Markdown 编辑/预览（命令面板 toggle-preview 与 Ctrl+Shift+V 共用单一实现） */
function togglePreview() {
  // 视觉标签无文本编辑面（diff 只读对比 / 图片预览 / 档案双模画布均未挂载 EditorCanvas）
  if (activeTab.value && isVisualKind(activeTab.value)) {
    // 命令入口必须有可感知结果：静默 return 会让用户以为命令失效（渲染层审计 P2）
    message.info(C().uiMessages.editorVisualCommandUnsupported)
    return
  }
  // txt 文件无预览渲染路径（renderedMarkdown 对非 markdown 恒为空串），切换只会得到空白面板
  if (activeTab.value?.fileType !== 'markdown') {
    message.info(C().uiMessages.markdownPreviewOnly)
    return
  }
  // 命令入口语义为「编辑 ↔ 预览」二态切换（分屏由工具栏三态切换承担）
  markdownViewMode.value = markdownViewMode.value === 'preview' ? 'edit' : 'preview'
}

function openPalette(mode: 'files' | 'commands') {
  commandPaletteMode.value = mode
  commandPaletteVisible.value = true
}

useMacMenu<'editor'>({
  'new-file': () => handleCommandExecute('new-file'),
  'quick-open': () => openPalette('files'),
  'command-palette': () => openPalette('commands'),
  save: saveActiveOrDiff,
  'rename-book': () => handleCommandExecute('rename-book'),
  'find-in-files': () => openGlobalSearch('find'),
  'toggle-sidebar': () => handleCommandExecute('toggle-sidebar'),
  'toggle-panel': () => handleCommandExecute('toggle-panel'),
  'toggle-assistant': handleFloatingToggle,
  'toggle-timeline': toggleTimeline,
  'toggle-theme': toggleTheme,
}, () => modalDialogOpen.value || replaceOverlay.value || commandPaletteVisible.value)

function handleCommandExecute(commandId: string) {
  commandPaletteVisible.value = false
  // 命令 id 为稳定字符串（与 CommandPalette 的 COMMANDS 定义一一对应），增删/调序不会错位
  switch (commandId) {
    case 'new-file': {
      // 命令面板入口不依赖右键上下文：仅当菜单当前打开（新鲜上下文）才在其目录下新建，
      // 否则回退正文目录——close() 只置 visible=false 不清 node，陈旧 node 会落到早已关闭的
      // 右键菜单目录，与 Ctrl+Shift+N 入口的固定「正文」目标漂移；beginCreate 在 node 缺失时
      // 静默返回，命令入口必须有可感知结果
      const node = contextMenuState.value.visible ? contextMenuState.value.node : null
      if (!beginCreateFor('file', node?.type === 'directory' ? node.path : bodyDir.value)) {
        message.warning(isScreenplayProject.value ? `未找到剧本目录（${SCREENPLAY_BODY_DIR}），请在文件树中右键新建。` : C().uiMessages.editorBodyDirMissing)
      }
      break
    }
    case 'save':
      saveActiveOrDiff()
      break
    case 'toggle-sidebar':
      sidebarOpen.value = !sidebarOpen.value
      break
    case 'toggle-panel':
      panelOpen.value = !panelOpen.value
      break
    case 'toggle-assistant':
      handleFloatingToggle()
      break
    case 'toggle-theme':
      toggleTheme()
      break
    case 'close-all-tabs':
      closeAllTabs()
      break
    case 'settings':
      openSettings()
      break
    case 'toggle-preview':
      togglePreview()
      break
    case 'batch-generate':
      openBatchGenerate()
      break
    case 'export-book':
      void handleExportBook()
      break
    case 'find':
      if (!editorCanvasRef.value?.openSearch()) message.info(C().uiMessages.editorFindUnavailableInView)
      break
    case 'replace':
      if (!editorCanvasRef.value?.openSearch(true)) message.info(C().uiMessages.editorFindUnavailableInView)
      break
    case 'find-in-files':
      openGlobalSearch('find')
      break
    case 'replace-in-files':
      openGlobalSearch('replace')
      break
    case 'rename-book':
      openRenameBook()
      break
    default:
      // 未知命令 id 不得静默：命令入口必须有可感知结果（与 new-file 分支的告警口径一致），
      // 面板/分发漂移（COMMANDS 增删未同步 switch）时用户可见而非无声失败
      message.warning(`未知命令：${commandId}`)
      break
  }
}
function handleCommandOpenFile(filePath: string) {
  commandPaletteVisible.value = false
  const target = findTreeNode(filePath, editor.fileTree)
  if (target) {
    void selectNode(target)
  }
}
async function initializeWorkspace() {
  const [catalogResult, treeResult, agentsResult] = await Promise.allSettled([
    window.inkmind.editor.getCatalogDescriptions(),
    refreshTreeExplicit(),
    chat.loadAgents(),
  ])
  const [workflowsResult, workflowRunsResult] = await Promise.allSettled([
    workflow.loadWorkflows(novelId.value),
    workflow.loadRuns(novelId.value),
  ])
  catalogDescriptions.value = catalogResult.status === 'fulfilled' ? catalogResult.value : {}
  // 失败留痕（渲染层 console.error 经 main.ts 转发落盘 logs/）：allSettled 不抛出，
  // 静默丢弃 rejected 结果会让「面板空/代理列表缺失」类故障无从定位
  const initFailures: Array<[string, PromiseSettledResult<unknown>]> = [
    ['目录描述', catalogResult], ['文件树', treeResult], ['代理列表', agentsResult],
    ['工作流列表', workflowsResult], ['工作流运行历史', workflowRunsResult],
  ]
  const failedLabels: string[] = []
  for (const [label, result] of initFailures) {
    if (result.status === 'rejected') {
      failedLabels.push(label)
      console.error(`[EditorLayout] 初始化加载失败（${label}）:`, result.reason)
    }
  }
  // 用户可见的失败面：部分面板没有自有错误槽（文件树/目录描述等失败呈现为「空面板」），
  // 只留日志会让用户把故障当成「工作空间是空的」
  if (failedLabels.length > 0) {
    message.warning(`部分工作台数据加载失败（${failedLabels.join('、')}），可重开窗口重试；详情见日志`)
  }
}

onMounted(() => {
  // Restore collapsed state from localStorage
  sidebarOpen.value = !sidebarCollapsed.value
  panelOpen.value = !panelCollapsed.value
  // 会话标识按小说隔离并跨重启延续：任何 agent IPC 前先注入 novelId（chat store 据此
  // 重载 localStorage 持久化的 sessionId，主进程历史键与重启前的会话衔接）
  chat.setNovelId(novelId.value)
  // 消息操作的文件影响面板执行器：小说窗口有编辑器缓冲/树刷新/版本视图链路，向 chat store 注入
  // 批量回滚实现（列表窗不注册 → fileRollbackAvailable=false，面板降级为仅丢弃对话）
  chat.setFileRollbackExecutor(executeFileRollbacks)
  document.addEventListener('click', closeContextMenuOnDocumentClick)
  window.addEventListener('paste', handleTreePasteEvent, true)
  // 树/编辑区滚动时菜单坐标失效：捕获阶段任一滚动即收起（菜单目标已快照，但浮层会压住无关行）
  document.addEventListener('scroll', closeContextMenuOnViewportChange, true)
  // 菜单互斥：其他区域（标签页/编辑器）右键菜单打开时关闭文件树菜单
  window.addEventListener(MENU_OPEN_EVENT, closeContextMenuOnDocumentClick)
  document.addEventListener('keydown', handleGlobalKeydown)
  // Escape 仲裁分发器：全窗口唯一 Escape 监听（各浮层以注册层参与，见 escape-layers）
  unbindEscapeDispatcher = bindEscapeDispatcher(document)
  agentEvents.start()
  // 官方问答工具问答卡订阅（幂等 init）：模型提问经 AGENT_QUESTION_ASKED 推入对话流尾部
  questions.init()
  // 审批卡订阅（幂等 init）：与面板是否展开无关，收起面板时顶栏徽标与任务条也要能看见待审批
  approvals.init()
  unsubscribeWorkflow = workflow.subscribeWorkflowEvents(novelId.value)
  unsubscribeImageGenerated = window.inkmind.image.onGenerated(() => { scheduleTreeRefresh() })
  // 外部直接改盘（编辑器/脚本/其他进程）也要把打开中的标签收敛到磁盘内容：
  // 此前该事件只有关系图画布订阅，普通文本标签只能靠关闭重开或手动刷新才看得到外部新内容
  unsubscribeTreeChanged = window.inkmind.editor.onTreeChanged(handleExternalTreeChanged)
  void initializeWorkspace()
  // 会话临时模型下拉数据源（失败不阻塞对话，默认模型路径恒可用；模型配置变更经下方 modelBindings 广播重载）
  void chat.loadSessionModels()
  void floating.loadSessionModels()
  // 跨窗口配置刷新：其他窗口保存选区快捷操作/代理建议/技能绑定/自定义代理后，本窗口内存副本过期，按 kind 重载
  unsubscribeRendererConfig = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind === 'selectionActions') void selectionActionsStore.reload()
    else if (payload.kind === 'agentSuggestions') void agentSuggestionsStore.reload()
    else if (payload.kind === 'skillBindings') void chat.reloadSkills()
    else if (payload.kind === 'modelBindings') { void chat.loadSessionModels(); void floating.loadSessionModels(); chat.refreshModelPreview(); floating.refreshModelPreview() }
    // 模型清单变化：会话下拉重载
    else if (payload.kind === 'modelList') { void chat.loadSessionModels(); void floating.loadSessionModels(); chat.refreshModelPreview(); floating.refreshModelPreview() }
    else if (payload.kind === 'fontSizes') void fontSizeStore.reload()
    else if (payload.kind === 'customAgents') { void chat.loadAgents(); void agentSuggestionsStore.reload() }
    else if (payload.kind === 'writingParams') writingParamsRevision.value += 1
  })
  // 记忆宽度可能来自更宽的窗口：进入时按当前视口收敛一次，窗口缩小时同步回收，保证编辑区最小宽度
  fitWidthsToViewport()
  clampTimelineHeight()
  window.addEventListener('resize', handleViewportResize)
  window.addEventListener('wheel', handleCtrlWheel, { capture: true, passive: false })
  window.addEventListener('beforeunload', handleBeforeUnload)
})

onUnmounted(() => {
  window.clearTimeout(treeReloadTimer)
  window.clearTimeout(treeChangeSyncTimer)
  unsubscribeTreeChanged?.()
  unsubscribeTreeChanged = undefined
  clearFontSizeHudTimer()
  chat.setFileRollbackExecutor(null)
  saveTimers.clearAll()
  window.removeEventListener('beforeunload', handleBeforeUnload)
  // 兜底移除仍在进行的底栏拖拽监听（拖拽中卸载时 mouseup 不会触发）；
  // 两侧水平面板的拖拽监听由各自 usePanelWidth 控制器在 onBeforeUnmount 收口
  cleanupTimelineDrag()
  document.removeEventListener('click', closeContextMenuOnDocumentClick)
  window.removeEventListener('paste', handleTreePasteEvent, true)
  document.removeEventListener('scroll', closeContextMenuOnViewportChange, true)
  window.removeEventListener(MENU_OPEN_EVENT, closeContextMenuOnDocumentClick)
  document.removeEventListener('keydown', handleGlobalKeydown)
  unbindEscapeDispatcher?.()
  unbindEscapeDispatcher = null
  unregisterEscapeFallback()
  window.removeEventListener('resize', handleViewportResize)
  window.removeEventListener('wheel', handleCtrlWheel, { capture: true })
  // 防抖窗口内的最后一步缩放补落盘，退出路由不丢
  fontSizeStore.flush()
  // 转录防抖尾部同理：卸载路径（路由切换）不得把最后一段对话留在内存里
  chat.flushPersistTranscript()
  agentEvents.stop()
  // 问答卡/审批卡订阅随宿主卸载退订（dispose 幂等，重挂 init 重订；在途卡片有意保留）
  questions.dispose()
  approvals.dispose()
  aiMode.clear()
  unsubscribeWorkflow?.()
  unsubscribeRendererConfig?.()
  unsubscribeImageGenerated?.()
})
let allowWindowClose = false
let windowClosePending = false
function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (allowWindowClose) {
    // 放行标记一次性消费（SettingsLayout 同款）：window.close() 的二次 beforeunload 派发
    // 不在 close() 同步栈内，同步复位会让二次派发重见 false 再拦截——确认框反复弹出且窗口不关
    allowWindowClose = false
    return
  }
  // 防抖窗口内的最后一步缩放补落盘：onUnmounted 只覆盖路由卸载，关窗路径此前丢失（审计 P2）；
  // 首派即冲刷（用户取消关闭时落盘已发生，与防抖尾随落盘语义等价，无副作用）
  fontSizeStore.flush()
  // 会话转录防抖尾部同样只在关窗路径丢失：历史槽是旧会话唯一的可见回看处，首派即冲刷
  chat.flushPersistTranscript()
  const hasDirtyText = editor.tabs.some(tab => ['dirty', 'saving'].includes(editor.editorContents[tab.id]?.saveState || 'clean'))
  // 版本对比右栏草稿不在 editorContents 里：只查文本缓冲会让「只改了对比草稿」的关窗静默丢内容
  const hasDirtyDiff = editor.tabs.some(tab =>
    tab.id.startsWith(DIFF_VERSION_PREFIX)
    && isDiffDraftDirty(versionDraftKey(tab.id.slice(DIFF_VERSION_PREFIX.length)))
  )
  // 可视化编辑器（导图/时间轴/角色关系图）与工作流编排的脏态在组件本地：宿主只看
  // editorContents 会漏掉它们，关窗时防抖窗口内的改动无处落盘
  const hasPendingVisual = hasPendingSaves()
  if (!hasDirtyText && !hasDirtyDiff && !hasPendingVisual) return
  event.preventDefault()
  event.returnValue = false
  if (windowClosePending) return
  windowClosePending = true
  void (async () => {
    const pendingSaved = await flushPendingSaves()
    if (!pendingSaved) {
      // 可视编辑面仍有未落盘内容：中止关闭并提示（窗口保持打开，内容留在编辑器里可重试/复制）
      message.warning(C().uiMessages.saveCancelledNotSaved)
      return
    }
    const ok = await prepareCloseTabs(editor.tabs.map(tab => tab.id))
    if (ok) {
      allowWindowClose = true
      window.close()
    }
  })().finally(() => {
    windowClosePending = false
    if (!allowWindowClose) window.inkmind.app.notifyCloseCancelled()
  })
}

onBeforeRouteLeave(() => {
  // 路由离开（切书/回列表）同样冲刷防抖尾部：历史槽是旧会话唯一的可见回看处，
  // 只覆盖关窗路径会让离开前的最后一段对话从历史中消失
  chat.flushPersistTranscript()
  fontSizeStore.flush()
  // 可视化编辑器与工作流编排同样先落盘再离开：切书会卸载组件，防抖尾部不冲就丢
  return flushPendingSaves().then(saved => {
    if (!saved) {
      message.warning(C().uiMessages.saveCancelledNotSaved)
      return false
    }
    return prepareCloseTabs(editor.tabs.map(tab => tab.id))
  })
})
</script>

<style scoped>
.workspace-shell {
  position: relative;
  display: flex;
  height: 100%;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  background: var(--ink-bg);
  color: var(--ink-text);
}

/* §一-34：磁盘分叉常驻横幅 */
.disk-divergence-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  background: var(--ink-surface-warning);
  border-bottom: 1px solid var(--ink-warning);
  color: var(--ink-warning);
  font-size: var(--ink-fs-sm);
}
.disk-divergence-content {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  flex: 1;
  min-width: 0;
}
.disk-divergence-icon {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
}
.disk-divergence-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.disk-divergence-actions {
  display: flex;
  gap: var(--ink-sp-2);
  flex-shrink: 0;
}

/* ── Topbar ── */
.workspace-topbar {
  display: flex;
  align-items: center;
  height: var(--ink-topbar-h);
  padding: 0 var(--ink-sp-3);
  gap: var(--ink-sp-2);
  border-bottom: 1px solid var(--ink-border);
  background: var(--ink-panel);
  -webkit-app-region: drag;
  z-index: var(--ink-z-dropdown);
}
.topbar-left, .topbar-center, .topbar-right {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
}
.topbar-left { flex: 0 1 auto; min-width: 0; overflow: hidden; }
.topbar-center { flex: 1; justify-content: center; min-width: 0; display: flex; align-items: center; gap: var(--ink-sp-2); }
.topbar-right { flex: 0 0 auto; }
.topbar-separator { width: 1px; height: 18px; margin: 0 var(--ink-sp-1); background: var(--ink-line); flex: 0 0 auto; }

.topbar-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--ink-icon-btn-size);
  height: var(--ink-icon-btn-size);
  border: none;
  border-radius: var(--ink-radius-md);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  transition: all var(--ink-duration-fast) var(--ink-ease-out);
  -webkit-app-region: no-drag;
  position: relative;
}
.topbar-btn:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.topbar-btn.active { background: var(--ink-surface-tint); color: var(--ink-accent); }
/* 浮窗关闭但任务在途：顶栏助手按钮右上角呼吸点，提示运行态与重开入口（F7 关窗后无中止入口的可见性补偿） */
.topbar-btn.running::after {
  content: '';
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ink-accent);
  animation: assistant-running-pulse 1.2s ease-in-out infinite;
}
@keyframes assistant-running-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
.topbar-btn .badge {
  position: absolute;
  top: var(--ink-sp-0);
  right: var(--ink-sp-0);
  min-width: 14px;
  height: 14px;
  padding: 0 var(--ink-sp-1);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-accent);
  color: var(--ink-on-primary);
  font-size: var(--ink-fs-micro);
  line-height: 14px;
  text-align: center;
}

.topbar-breadcrumb {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  font-size: var(--ink-fs-base);
  margin-left: var(--ink-sp-1);
  min-width: 0;
  overflow: hidden;
}
/* 顶栏整体是窗口拖拽区：书名（重命名入口）与输入框必须显式退出拖拽，
   否则点击被 OS 当成拖窗、内联重命名永远进不去 */
.breadcrumb-novel { font-weight: 600; color: var(--ink-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: min(180px, 16vw); -webkit-app-region: no-drag; }
/* 书名点击面补到 24px 高（行内文字本身 21px）：面包屑书名是进入内联重命名的唯一入口，
   与左右分隔符紧邻，21px 点击区偏低。顶栏 48px 高，纵向留白容纳得下。 */
.breadcrumb-novel-clickable { cursor: pointer; border-radius: var(--ink-radius-sm); padding: 2px var(--ink-sp-1); }
.breadcrumb-novel-clickable:hover { background: var(--ink-surface-hover); }
.breadcrumb-novel-clickable:focus-visible { outline: 2px solid var(--ink-primary); outline-offset: 1px; }
input.breadcrumb-novel-edit {
  font: inherit;
  font-weight: 600;
  color: var(--ink-text);
  background: var(--ink-bg-sub);
  border: 1px solid var(--ink-primary);
  border-radius: var(--ink-radius-sm);
  padding: 0 var(--ink-sp-1);
  min-width: 120px;
}
.breadcrumb-sep { color: var(--ink-text-disabled); flex-shrink: 0; }
.breadcrumb-file { color: var(--ink-text-sub); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: min(220px, 22vw); }

.topbar-search {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  width: 320px;
  max-width: 40vw;
  height: 32px;
  padding: 0 var(--ink-sp-3);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-bg);
  color: var(--ink-text-sub);
  cursor: text;
  font-size: var(--ink-fs-sm);
  -webkit-app-region: no-drag;
  transition: border-color var(--ink-duration-fast);
}
.topbar-search:hover { border-color: var(--ink-primary); }
.search-placeholder { flex: 1; }
.topbar-search kbd {
  padding: var(--ink-sp-0) var(--ink-sp-1);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-xs);
  font: var(--ink-fs-micro)/1 var(--ink-font-mono);
  /* 快捷键提示是常驻可读信息（非禁用态）：--ink-text-disabled 压在顶栏底上仅 3.01:1 */
  color: var(--ink-text-sub);
}

/* ── Body ── */
.workspace-body {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* ── Collapsed rails：左右栏收起后贴边的图标轨，点击展开（48px：可点、可聚焦、带徽标） ── */
.collapsed-rail { display: flex; flex: 0 0 var(--ink-rail-w); min-width: 0; flex-direction: column; align-items: center; justify-content: flex-start; gap: var(--ink-sp-2); padding: var(--ink-sp-3) 0; border: 0; background: var(--ink-panel); color: var(--ink-text-sub); cursor: pointer; }
.collapsed-rail:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.collapsed-rail:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.collapsed-rail--left { border-right: 1px solid var(--ink-line); }
.collapsed-rail--right { border-left: 1px solid var(--ink-line); }
/* ── Sidebar ── */
.workspace-sidebar {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  width: 0;
  min-width: 0;
  overflow: hidden;
  border-right: 1px solid transparent;
  background: var(--ink-panel);
  transition: width var(--ink-duration-base) var(--ink-ease-out);
}
.workspace-sidebar.open {
  border-right-color: var(--ink-border);
}
/* 拖拽调宽期间禁用宽度过渡：逐帧内联 width 与过渡叠加会产生橡皮筋滞后 */
.workspace-sidebar.is-resizing,
.workspace-panel.is-resizing {
  transition: none;
}

.sidebar-search {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-2) var(--ink-sp-3);
}
.sidebar-search > :first-child { flex: 1 1 auto; min-width: 0; }

.sidebar-sections {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ink-sp-1);
  padding: 0 var(--ink-sp-3) var(--ink-sp-2);
}
.section-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border: 1px solid transparent;
  border-radius: var(--ink-radius-sm);
  background: var(--ink-surface-chip);
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  transition: all var(--ink-duration-fast);
}
.section-btn:hover { border-color: var(--ink-border); color: var(--ink-text); }
.section-btn.active { background: var(--ink-accent-soft); border-color: var(--ink-accent-line); color: var(--ink-accent); font-weight: 600; }

.sidebar-divider {
  height: 1px;
  margin: 0 var(--ink-sp-3);
  background: var(--ink-border-light);
}

.sidebar-tree {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--ink-sp-2) 0;
}
.sidebar-tree.is-root-drag-over {
  background: var(--ink-surface-tint);
  box-shadow: inset 0 0 0 1px var(--ink-accent-soft);
}
.tree-loading, .tree-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-6);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}

.sidebar-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border-top: 1px solid var(--ink-border-light);
  font-size: var(--ink-fs-micro);
  color: var(--ink-text-sub);
}
.footer-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
}
.footer-btn:hover { background: var(--ink-surface-hover); }
.footer-btn:disabled { cursor: default; opacity: 0.6; }
.footer-btn :deep(.n-icon.spinning) { animation: footer-refresh-spin 0.9s linear infinite; }
@keyframes footer-refresh-spin { to { transform: rotate(360deg); } }

/* ── Center ── */
.workspace-center {
  position: relative;
  flex: 1;
  min-width: 480px; /* CSS min-width:480px 与脚本层 centerMinWidth() 同源，改动需双侧同步：过渡帧/异常状态下编辑区也不被两侧面板压没 */
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* 编辑区 + 剧本场次导航：非剧本标签时仅 EditorCanvas 填充；剧本标签时右侧常驻导航。
   min-width:0 保证窄窗口下导航不被编辑区最小内容宽度顶出容器。 */
.editor-script-shell {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow: hidden;
}
.editor-script-shell > :deep(.editor-canvas) { min-width: 0; flex: 1; }
/* 大纲格式宿主（.mind/.tl，与 EditorCanvas 互斥渲染）：卡片外观对齐 .editor-canvas，纵向承载 FileTabs + 各格式编辑器 */
.outline-canvas-wrap {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-xl);
  background: var(--ink-canvas-elevated);
  box-shadow: var(--ink-shadow-sm);
}
/* 图片预览宿主（与 EditorCanvas 互斥渲染）：卡片外观对齐 .editor-canvas（该样式属 EditorCanvas
   scoped 域，此处按同一 token 组自建），纵向布局承载 FileTabs + ImagePreview */
.image-canvas {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-xl);
  background: var(--ink-canvas-elevated);
  box-shadow: var(--ink-shadow-sm);
}
/* FileTabs 宿主级配色覆盖（对齐 EditorCanvas :deep(.file-tabs) 同款口径） */
.image-canvas :deep(.file-tabs) { padding-inline: var(--ink-sp-2); border-bottom-color: var(--ink-line); background: var(--ink-panel-sub); }

/* ── Right Panel ── */
.workspace-panel {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  width: 0;
  min-width: 0;
  overflow: hidden;
  border-left: 1px solid transparent;
  background: var(--ink-panel);
  transition: width var(--ink-duration-base) var(--ink-ease-out);
}
.workspace-panel:not(.open),
.workspace-sidebar:not(.open) { visibility: hidden; }
.workspace-panel.open {
  container: assistant / size;
  border-left-color: var(--ink-border);
}
/* 窄视口：右侧面板改为覆盖层浮于编辑区之上，避免 flex 挤压把面板压到 0 宽；侧栏保持文档流以保留文件树可用性。
   窗口 minWidth 1280（window-manager）下生产视口不会低于 860；该断点服务于
   CDP 视口模拟（model-chat-ui 480px 用例）与未来窗口下限调整，集成测试 design-system 钉住其存在 */
@media (max-width: 860px) {
  .workspace-panel {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    max-width: 88vw;
    z-index: var(--ink-z-overlay);
    box-shadow: var(--ink-shadow-lg);
  }
}
/* ── Resize Handles ── */
/* ── 底栏顶缘拖拽手柄（垂直）：两侧水平手柄已由 components/chat/PanelResizeHandle 承担，
   其宽度走 --ink-panel-handle-width 变量（根级注入），此处只留底栏这一条垂直手柄 ── */
.resize-handle--top {
  position: relative;
  width: auto;
  min-width: 0;
  height: var(--ink-panel-handle-width);
  min-height: var(--ink-panel-handle-width);
  cursor: ns-resize;
  z-index: var(--ink-z-sticky);
  background: transparent;
  transition: background var(--ink-duration-fast);
  flex-shrink: 0;
}
.resize-handle--top:hover,
.resize-handle--top.is-dragging { background: var(--ink-accent); }
.resize-handle--top::after {
  content: '';
  position: absolute;
  inset: -3px 0;
}
.resize-handle--top:focus-visible {
  outline: 2px solid var(--ink-accent);
  outline-offset: -2px;
}

/* 上下文挂载动作簇的间距由 ChatComposer 的 .chat-composer-scope-actions flex gap 承担，
   此处不再叠一条 margin 规则（两处都给间距会在 gap 之外多出一段视觉间隔） */
/* 挂载入口按钮本体在 global.scss 的 .ink-scope-action（列表窗全局助手共用同一份样式） */
/* 表头动作钮（历史/新建会话）：几何与共用表头 components/chat/ChatPanelHeader 的 .chat-panel-btn 同款 */
.panel-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
}
.panel-btn:hover { background: var(--ink-surface-hover); }

/* 上下文挂载动作簇：作用域按钮与「加文件」并排，间距由 ChatComposer 的
   .chat-composer-scope-actions flex gap 承担，此处不再叠一条 margin 规则。
   挂载入口按钮本体在 global.scss 的 .ink-scope-action（列表窗全局助手共用同一份样式） */

/* ── Context Menu ── */
/* 基类 .ink-context-menu（global.scss）提供容器与菜单项公共样式，此处只保留差异 */
.tree-context-menu { min-width: 188px; overflow: visible; }
.tree-context-menu :deep(.n-icon) { color: var(--ink-text-sub); font-size: var(--ink-fs-lg); }
.menu-divider { height: 1px; margin: var(--ink-sp-1) var(--ink-sp-1); background: var(--ink-line-strong); }
/* 「复制路径」子菜单（IDEA Copy Path/Reference 同构）：形态与 EditorCanvas 的 AI 子菜单一致——
   hover 展开 + 悬停桥接间隙；基类 overflow:hidden 会裁剪溢出子菜单，容器已在上方放开 */
.submenu-trigger { position: relative; }
.path-submenu {
  position: absolute;
  z-index: var(--ink-z-context-menu);
  top: -5px;
  left: calc(100% + var(--ink-sp-1));
  min-width: 120px;
  /* 宽度受限（用户契约）：上限内值列全量展示；超长值由 JS 头部省略（保尾），CSS 不再裁尾 */
  max-width: min(600px, 75vw);
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.path-submenu::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  right: 100%;
  width: calc(var(--ink-sp-1) + 1px);
}
.path-submenu button { padding: var(--ink-sp-2) var(--ink-sp-2); font-size: var(--ink-fs-sm); white-space: nowrap; }
/* 待复制值预览列（IDEA 复制子菜单同构）：标签定宽成列、值左对齐同列起始；单行不换行。
   超长值 truncateTail 头部省略、尾部关键段保留；40 字上限的最坏像素宽（全 CJK）仍小于
   max-width，故 .path-value 无需 overflow 裁切（裁尾会吃掉关键部分） */
.path-submenu .path-kind { flex: none; min-width: 4em; }
.path-submenu .path-value {
  margin-left: var(--ink-sp-2);
  color: var(--ink-text-sub);
}
/* 主菜单贴近视口右缘时（openPathSubmenu 判定）子菜单翻转为向左展开，避免超出视口被裁剪不可达 */
.tree-context-menu.menu-flip .path-submenu {
  left: auto;
  right: calc(100% + var(--ink-sp-1));
}
.tree-context-menu.menu-flip .path-submenu::before {
  right: auto;
  left: 100%;
}
.rename-error { margin-top: var(--ink-sp-2); color: var(--ink-error); font-size: var(--ink-fs-sm); }
.workspace-scope-tree { max-height: min(520px, 60vh); overflow: auto; overscroll-behavior: contain; }
.workspace-scope-tree :deep(.n-tree-node-content) { height: 32px; }
/* 任务条与全局搜索面板同为 workspace-center 顶部居中 absolute 浮层（同 z-sticky）：
   任务条运行期间搜索面板下移让位，中止入口不被整块压住（AI 任务在跑却无法取消的感知死角） */
.global-search-panel.gsp-offset-taskbar { top: calc(var(--ink-tabstrip-h) + var(--ink-sp-8)); }

/* ── 底部工具面板：常态 44px 摘要条（只留页签 + 摘要 + 折叠开关），展开态为记忆高度的面板 ── */
.workspace-timeline { display: flex; flex: 0 0 auto; min-height: 0; flex-direction: column; margin: 0 var(--ink-sp-3) var(--ink-sp-3); border: 1px solid var(--ink-line); border-radius: var(--ink-radius-lg); background: var(--ink-panel); box-shadow: var(--ink-shadow-xs); overflow: hidden; }
.workspace-timeline.is-open { position: relative; border-color: var(--ink-border); box-shadow: var(--ink-shadow-sm); }
.timeline-grip { position: absolute; top: calc(var(--ink-sp-1) + 1px); left: 50%; z-index: var(--ink-z-sticky); width: 42px; height: 4px; transform: translateX(-50%); border-radius: var(--ink-radius-pill); background: var(--ink-line-strong); pointer-events: none; }
.timeline-bar { position: relative; display: flex; flex: 0 0 auto; align-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-0) var(--ink-sp-2) var(--ink-sp-0) var(--ink-sp-3); min-height: 42px; }
.workspace-timeline.is-open .timeline-bar { padding-top: var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); }
.timeline-summary { min-width: 0; overflow: hidden; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); text-overflow: ellipsis; white-space: nowrap; }
/* 底栏页签：透明底 + sub 字色、选中挂 panel 底，与侧栏/顶栏页签同族 */
.timeline-tabs { display: flex; align-items: center; gap: var(--ink-sp-1); min-width: 0; }
.timeline-tabs button { min-height: 24px; border: 1px solid transparent; border-radius: var(--ink-radius-xs); background: none; color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-xs); padding: 2px var(--ink-sp-2); white-space: nowrap; }
.timeline-tabs button:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.timeline-tabs button[aria-selected="true"] { border-color: var(--ink-line); background: var(--ink-panel-raised); color: var(--ink-text); }
.timeline-collapse { display: flex; margin-left: auto; align-items: center; justify-content: center; flex: none; width: 24px; height: 24px; border: 0; border-radius: var(--ink-radius-xs); background: transparent; color: var(--ink-text-sub); cursor: pointer; }
.timeline-collapse:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.timeline-collapse:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: 1px; }
.timeline-body { display: flex; min-height: 0; flex: 1 1 auto; flex-direction: column; overflow: hidden; }

/* ── Responsive：窗口 minWidth 1280（window-manager），视口断点永不触发，降级走中栏容器查询 ── */

/* ── 全局替换执行遮罩（阻塞式，替换飞行期间封锁全部输入） ── */
.replace-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--ink-z-blocking);
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-3);
  align-items: center;
  justify-content: center;
  background: var(--ink-overlay);
  backdrop-filter: blur(var(--ink-panel-blur));
  color: var(--ink-text);
  font-size: var(--ink-fs-lg);
}
.replace-report-summary { margin: 0 0 var(--ink-sp-2); }
.replace-report-skipped {
  margin: 0;
  padding-left: var(--ink-sp-4);
  max-height: 200px;
  overflow-y: auto;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
}
.replace-report-warn { color: var(--ink-warning); }
.version-diff-surface { display: flex; min-height: 0; flex: 1; flex-direction: column; padding: var(--ink-sp-2) var(--ink-sp-3); }
.version-diff-error { flex: 1; }
.version-diff-surface :deep(.idea-diff-view) { min-height: 0; flex: 1; }
.version-diff-spin { flex: 1; }
.version-preview-switch { display: flex; flex: 0 0 auto; align-items: center; gap: var(--ink-sp-2); margin-bottom: var(--ink-sp-2); }
.version-preview-switch > .version-path { min-width: 0; flex: 1; overflow: hidden; color: var(--ink-text-sub); text-overflow: ellipsis; white-space: nowrap; }
.version-preview-switch > .version-switch-trigger { display: inline-flex; flex: 0 0 auto; }

/* ── 字号缩放中央 HUD（IDEA 式）：窗口正中浮出，纯展示不拦点击 ── */
.font-size-hud {
  position: fixed;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  z-index: var(--ink-z-overlay);
  display: flex;
  align-items: baseline;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-4) var(--ink-sp-6);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-panel-raised);
  border: 1px solid var(--ink-border-light);
  box-shadow: var(--ink-shadow-md);
  backdrop-filter: blur(var(--ink-panel-blur));
  pointer-events: none;
}
.font-hud-size {
  color: var(--ink-text);
  font-size: var(--ink-fs-hero);
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.font-hud-enter-active,
.font-hud-leave-active {
  transition: opacity var(--ink-duration-fast) var(--ink-ease-out);
}
.font-hud-enter-from,
.font-hud-leave-to {
  opacity: 0;
}
:deep(.n-card.script-preview-modal) { width: min(960px, 94vw); }
.script-preview-frame {
  width: 100%;
  height: min(78vh, 980px);
  border: 0;
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
}

/* ── 墨灵 2.0 无界工作台：浮岛式三栏布局（顶栏/侧栏/编辑区/助手区统一圆角与层次） ── */
.workspace-shell {
  background:
    radial-gradient(960px 480px at 12% -14%, color-mix(in srgb, var(--ink-accent) 9%, transparent), transparent 68%),
    radial-gradient(820px 420px at 96% 4%, color-mix(in srgb, var(--ink-primary) 6%, transparent), transparent 72%),
    var(--ink-bg);
}
.workspace-topbar {
  height: 54px;
  margin: 10px 10px 0;
  padding: 0 var(--ink-sp-4);
  border: 1px solid var(--ink-border);
  border-radius: 16px;
  background: color-mix(in srgb, var(--ink-panel-raised) 80%, transparent);
  box-shadow: var(--ink-shadow-sm);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.workspace-body {
  gap: 10px;
  padding: 10px;
}
.workspace-sidebar {
  border: 0;
  border-radius: 18px;
  background: transparent;
}
.workspace-sidebar.open {
  border: 1px solid var(--ink-border);
  background: color-mix(in srgb, var(--ink-panel) 92%, transparent);
  box-shadow: var(--ink-shadow-xs);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.workspace-panel {
  border: 0;
  border-radius: 18px;
  background: transparent;
}
.workspace-panel.open {
  border: 1px solid var(--ink-border);
  background: color-mix(in srgb, var(--ink-panel) 92%, transparent);
  box-shadow: var(--ink-shadow-xs);
  backdrop-filter: blur(var(--ink-panel-blur));
}
.workspace-center {
  min-width: 480px;
}
.collapsed-rail {
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  background: color-mix(in srgb, var(--ink-panel) 78%, transparent);
  align-self: stretch;
}
.collapsed-rail--left, .collapsed-rail--right { border: 1px solid var(--ink-border); }
.topbar-search {
  width: 280px;
  border-color: transparent;
  border-radius: 12px;
  background: var(--ink-panel-sub);
}
.topbar-search:hover { border-color: var(--ink-accent-line); background: var(--ink-panel-raised); }
.topbar-ask {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: 12px;
  background: linear-gradient(135deg, var(--ink-accent), color-mix(in srgb, var(--ink-accent) 68%, var(--ink-primary)));
  color: var(--ink-on-primary);
  font-size: var(--ink-fs-sm);
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: var(--ink-shadow-xs);
  transition: transform var(--ink-duration-fast) var(--ink-ease-out), filter var(--ink-duration-fast) var(--ink-ease-out), box-shadow var(--ink-duration-fast) var(--ink-ease-out);
  -webkit-app-region: no-drag;
}
.topbar-ask:hover { filter: brightness(1.06); transform: translateY(-1px); box-shadow: var(--ink-shadow-sm); }
.topbar-ask:active { transform: translateY(0); }
.sidebar-search { padding: 12px 12px 8px; }
.sidebar-sections { padding: 0 12px 10px; gap: 6px; }
.section-btn { border-radius: 999px; padding: 5px 10px; }
.section-btn.active { box-shadow: inset 0 0 0 1px var(--ink-accent-line); }
.workspace-timeline {
  margin: 0 10px 10px;
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  background: color-mix(in srgb, var(--ink-panel-raised) 78%, transparent);
  backdrop-filter: blur(var(--ink-panel-blur));
}
</style>
