<script setup>
import { computed } from 'vue'
import AppMenuBar from './AppMenuBar.vue'

const props = defineProps({
  title: {
    type: String,
    default: '',
  },
  menus: {
    type: Array,
    default: () => [],
  },
  showControls: {
    type: Boolean,
    default: true,
  },
  minimizable: {
    type: Boolean,
    default: true,
  },
  maximizable: {
    type: Boolean,
    default: true,
  },
  closable: {
    type: Boolean,
    default: true,
  },
  flat: {
    type: Boolean,
    default: false,
  },
  barClass: {
    type: String,
    default: 'cp-titlebar',
  },
  titleClass: {
    type: String,
    default: 'cp-titlebar-title',
  },
  dragClass: {
    type: String,
    default: 'cp-titlebar-drag',
  },
  controlsClass: {
    type: String,
    default: 'cp-window-controls',
  },
})

const emit = defineEmits(['menuSelect', 'minimize', 'toggleMaximize', 'close'])

function nativeWindow() {
  return globalThis.crabkit?.window || null
}

const resolvedTitle = computed(() => props.title || nativeWindow()?.state?.title || '')
const isMaximized = computed(() => !!nativeWindow()?.state?.maximized)

function onDragStart() {
  nativeWindow()?.startDragging()
}

function onDragDoubleClick() {
  if (!props.maximizable) return
  nativeWindow()?.toggleMaximize()
  emit('toggleMaximize')
}

function onMinimize() {
  nativeWindow()?.minimize()
  emit('minimize')
}

function onToggleMaximize() {
  nativeWindow()?.toggleMaximize()
  emit('toggleMaximize')
}

function onClose() {
  nativeWindow()?.close()
  emit('close')
}
</script>

<template>
  <header v-if="flat" :class="barClass">
    <slot name="brand">
      <span :class="titleClass">{{ resolvedTitle }}</span>
    </slot>
    <slot name="menu">
      <AppMenuBar
        v-if="menus && menus.length"
        :menus="menus"
        @select="item => emit('menuSelect', item)"
      />
    </slot>
    <div
      :class="dragClass"
      @mousedown.left="onDragStart"
      @dblclick="onDragDoubleClick"
    >
      <slot name="center" />
    </div>
    <slot name="actions" />
    <slot
      v-if="showControls"
      name="controls"
      :is-maximized="isMaximized"
      :minimize="onMinimize"
      :toggle-maximize="onToggleMaximize"
      :close="onClose"
    >
      <div :class="controlsClass">
        <button
          v-if="minimizable"
          type="button"
          class="cp-win-btn"
          aria-label="Minimize"
          @click="onMinimize"
        >—</button>
        <button
          v-if="maximizable"
          type="button"
          class="cp-win-btn"
          :aria-label="isMaximized ? 'Restore' : 'Maximize'"
          @click="onToggleMaximize"
        >{{ isMaximized ? '❐' : '□' }}</button>
        <button
          v-if="closable"
          type="button"
          class="cp-win-btn cp-win-btn-close"
          aria-label="Close"
          @click="onClose"
        >✕</button>
      </div>
    </slot>
  </header>

  <header v-else :class="barClass">
    <div class="cp-titlebar-left">
      <slot name="brand">
        <span :class="titleClass">{{ resolvedTitle }}</span>
      </slot>
      <slot name="menu">
        <AppMenuBar
          v-if="menus && menus.length"
          :menus="menus"
          @select="item => emit('menuSelect', item)"
        />
      </slot>
    </div>

    <div
      :class="dragClass"
      @mousedown.left="onDragStart"
      @dblclick="onDragDoubleClick"
    >
      <slot name="center" />
    </div>

    <div class="cp-titlebar-right">
      <slot name="actions" />
      <slot
        v-if="showControls"
        name="controls"
        :is-maximized="isMaximized"
        :minimize="onMinimize"
        :toggle-maximize="onToggleMaximize"
        :close="onClose"
      >
        <div :class="controlsClass">
          <button
            v-if="minimizable"
            type="button"
            class="cp-win-btn"
            aria-label="Minimize"
            @click="onMinimize"
          >—</button>
          <button
            v-if="maximizable"
            type="button"
            class="cp-win-btn"
            :aria-label="isMaximized ? 'Restore' : 'Maximize'"
            @click="onToggleMaximize"
          >{{ isMaximized ? '❐' : '□' }}</button>
          <button
            v-if="closable"
            type="button"
            class="cp-win-btn cp-win-btn-close"
            aria-label="Close"
            @click="onClose"
          >✕</button>
        </div>
      </slot>
    </div>
  </header>
</template>

<style>
.cp-titlebar {
  display: flex;
  flex-direction: row;
  align-items: center;
  height: 36px;
  width: 100%;
  padding-left: 12px;
  background: #f3f4f6;
  color: #1f2430;
  border-bottom: 1px solid #e2e5ec;
  user-select: none;
  flex-shrink: 0;
}

.cp-titlebar-left {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  height: 100%;
  flex-shrink: 0;
}

.cp-titlebar-title {
  font-size: 13px;
  font-weight: 600;
  padding-right: 4px;
}

.cp-titlebar-drag {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  flex: 1;
  height: 100%;
  min-width: 24px;
}

.cp-titlebar-right {
  display: flex;
  flex-direction: row;
  align-items: center;
  height: 100%;
  flex-shrink: 0;
}

.cp-window-controls {
  display: flex;
  flex-direction: row;
  align-items: center;
  height: 100%;
}

.cp-win-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 42px;
  height: 100%;
  border: 0;
  background: transparent;
  color: #1f2430;
  font-size: 12px;
  cursor: pointer;
}

.cp-win-btn:hover {
  background: #e4e7ee;
}

.cp-win-btn-close:hover {
  background: #d93848;
  color: #ffffff;
}
</style>
