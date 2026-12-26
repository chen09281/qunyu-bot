<script setup>
import { onUnmounted, ref } from 'vue';

const props = defineProps({ id: { type: String, required: true } });
const value = ref(null);
const feedback = ref('');
let reset;
onUnmounted(() => clearTimeout(reset));

async function copyId() {
  let copied = false;
  try {
    await navigator.clipboard.writeText(props.id);
    copied = true;
  } catch {
    // The console also runs over plain HTTP, where Clipboard API may be unavailable.
    if (!value.value) return;
    const selection = window.getSelection();
    selection?.selectAllChildren(value.value);
    try {
      copied = selection?.toString() === props.id && document.execCommand('copy');
    } catch { /* Keep the ID selected for manual copying. */ }
    if (copied) selection.removeAllRanges();
  }
  if (!value.value) return;
  feedback.value = copied ? '已复制' : '请手动复制';
  clearTimeout(reset);
  reset = setTimeout(() => { feedback.value = ''; }, 2500);
}
</script>

<template>
  <div class="task-id">
    <span>任务 ID</span>
    <code ref="value">{{ id }}</code>
    <button class="text-button" type="button" aria-label="复制任务 ID" @click="copyId">
      <span aria-live="polite">{{ feedback || '复制' }}</span>
    </button>
  </div>
</template>

<style scoped>
.task-id { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 10px; font-size: 12px; color: var(--muted); }
.task-id code { font-family: ui-monospace, Menlo, Consolas, monospace; color: var(--ink); overflow-wrap: anywhere; user-select: all; }
.task-id button { padding: 4px; font-size: 12px; }
</style>
