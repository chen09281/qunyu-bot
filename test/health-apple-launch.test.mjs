import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/health-planner/monitor/monitor.js', import.meta.url), 'utf8');

function harness(packet, { clipboardOk = true, clipboardWrite = null, plainHttp = false, confirm = true, savedName = '' } = {}) {
  class Element {
    constructor(tag = 'div') { this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.attributes = {}; this.classList = { add() {}, remove() {}, toggle() {} }; this.value = ''; this.checked = false; }
    append(...children) {
      for (const child of children) {
        this.children.push(child);
        if (this.tag === 'select' && child?.tag === 'option' && (child.selected || this.value === '')) this.value = child.value;
      }
    }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
    querySelectorAll(tag) { return this.children.flatMap(child => [child, ...(child.querySelectorAll?.(tag) || [])]).filter(child => child.tag === tag); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    remove() {}
    focus() {}
    select() {}
    setSelectionRange() {}
    async click() { for (const fn of this.listeners.click || []) await fn({ preventDefault() {} }); }
    async change(nextChecked) {
      if (typeof nextChecked === 'boolean') this.checked = nextChecked;
      for (const fn of this.listeners.change || []) await fn({ target: this });
    }
  }
  const elements = new Map();
  const calls = [], copies = [], store = new Map(savedName ? [['healthAppleImportShortcutName', savedName]] : []);
  const document = {
    createElement: tag => new Element(tag),
    createTextNode: text => ({ textContent: text }),
    getElementById: id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    body: new Element(),
    execCommand(command) {
      if (!plainHttp || command !== 'copy') return false;
      copies.push(this.body.children.at(-1).value);
      return true;
    }
  };
  const window = { location: { href: '' }, confirm: () => confirm };
  const clipboard = plainHttp ? undefined : { async writeText(value) {
    if (clipboardWrite) return clipboardWrite(value);
    if (!clipboardOk) throw Error('blocked');
    copies.push(value);
  } };
  const context = { document, window, navigator: { clipboard },
    localStorage: { getItem: key => store.get(key) || null, setItem: (key, value) => store.set(key, value) },
    fetch: async (_url, options) => {
      if (!options?.body) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            users: [{ userId: '12345', userName: '测试' }],
            selectedUser: { userId: '12345', userName: '测试', pendingAppleSync: [], unsyncedCounts: { meals: 0, vitals: 0, total: 0 } },
            daily: [],
            meals: [],
            profiles: [],
            summary: {}
          })
        };
      }
      const body = JSON.parse(options.body);
      calls.push(body);
      return { ok: true, status: 200, json: async () => body.action === 'packet' ? { packet } : { mealsMarked: 1, vitalsMarked: 0, mealsUnmarked: 1, vitalsUnmarked: 0, queuedCount: 1, totalPending: 1 } };
    },
    Blob, URL, setTimeout, clearTimeout, Intl, Date, console };
  const head = source.slice(0, source.lastIndexOf("  document.querySelectorAll('[data-range]')"));
  runInNewContext(`${head}\n globalThis.__monitor = { state, renderAppleSyncModalContent, openAppleSyncModal, renderMealsTable, renderDailyTable, openMealModal, openDailyModal }; })();`, context);
  context.__monitor.state.userId = '12345';
  context.__monitor.state.data = {
    selectedUser: { userId: '12345', pendingAppleSync: [], unsyncedCounts: { total: packet.items.length } },
    daily: [{
      day: '2026-11-15', mealCount: 1, calories: 520, proteinG: 35, carbsG: 50, fatG: 15,
      weightKg: 71.2, bodyFatPct: 19.0, appleSynced: false, appleVitalSyncedAt: null, appleVitalQueued: false,
      hasVitalSyncData: true, appleMealsSyncableCount: 1, appleMealsSyncedCount: 1, appleMealsQueuedCount: 0,
      appleWritebackTotal: 2, appleWritebackSyncedCount: 1, appleWritebackSynced: false
    }],
    meals: [{
      id: 'm-1', day: '2026-11-15', mealType: 'lunch', summary: '牛肉饭',
      calories: 520, proteinG: 35, carbsG: 50, fatG: 15, source: 'text',
      loggedAt: Date.parse('2026-11-15T12:00:00+08:00'), appleSyncedAt: Date.parse('2026-11-15T12:10:00+08:00'), appleQueued: false
    }]
  };
  context.__monitor.renderAppleSyncModalContent();
  const button = prefix => document.getElementById('editor-modal-body').querySelectorAll('button').find(el => el.textContent?.startsWith(prefix));
  const link = prefix => document.getElementById('editor-modal-body').querySelectorAll('a').find(el => el.textContent?.startsWith(prefix));
  const input = document.getElementById('editor-modal-body').querySelectorAll('input').find(el => el.name === 'shortcutName');
  return { calls, copies, window, button, link, input, context, elements };
}

const packet = { items: [{ id: 'old-1' }], counts: { meals: 1, vitals: 0 } };
test('preparing a packet shows a real shortcut link; explicit confirmation marks only exported ids', async () => {
  const h = harness(packet);
  await h.button('📲').click();
  assert.deepEqual(h.calls.map(call => call.action), ['packet']);
  assert.equal(h.window.location.href, '');
  assert.match(h.link('打开快捷指令').href, /^shortcuts:\/\/run-shortcut/);
  assert.deepEqual(JSON.parse(new URL(h.link('打开快捷指令').href).searchParams.get('text')), packet);
  assert.equal(h.context.__monitor.state.appleExport, null);
  await h.button('✅').click();
  assert.deepEqual(h.calls.map(call => call.action), ['packet']);
  await h.link('打开快捷指令').click();
  await h.button('✅').click();
  assert.equal(h.calls[1].action, 'mark-synced');
  assert.deepEqual([...h.calls[1].ids], ['old-1']);
  assert.equal(h.calls[1].from, undefined);
});

test('renamed shortcut is URL encoded and stored', async () => {
  const h = harness(packet);
  assert.equal(h.input.value, '导入未同步记录到Apple健康');
  h.input.value = '导入未同步记录到 Apple 健康 (1)';
  await h.button('📲').click();
  assert.equal(new URL(h.link('打开快捷指令').href).searchParams.get('name'), h.input.value);
  assert.equal(h.context.localStorage.getItem('healthAppleImportShortcutName'), h.input.value);
});

test('saved shortcut name is restored in the editable field', () => {
  const h = harness(packet, { savedName: '导入未同步记录到Apple健康 (1)' });
  assert.equal(h.input.value, '导入未同步记录到Apple健康 (1)');
});

test('large packet with blocked clipboard does not launch or mark', async () => {
  const h = harness({ items: [{ id: 'old-1', content: 'x'.repeat(11000) }] }, { clipboardOk: false });
  await h.button('📲').click();
  assert.equal(h.link('打开快捷指令'), undefined);
  assert.equal(h.context.__monitor.state.appleExport, null);
  await h.button('复制数据包').click();
  assert.equal(h.window.location.href, '');
  assert.equal(h.link('打开快捷指令'), undefined);
  assert.deepEqual(h.calls.map(call => call.action), ['packet']);
  assert.match(h.elements.get('editor-modal-notice').textContent, /复制到剪贴板失败/);
});

test('中文历史记录按编码后的链接长度切换到剪贴板导入', async () => {
  const oldPacket = { items: [{ id: 'old-1', summary: '牛肉面'.repeat(300) }] };
  assert.ok(JSON.stringify(oldPacket).length < 10000);
  const h = harness(oldPacket, { plainHttp: true });
  await h.button('📲').click();
  assert.equal(h.link('打开快捷指令'), undefined);
  assert.equal(h.context.__monitor.state.appleExport, null);
  assert.deepEqual(h.copies, []);
  await h.button('复制数据包').click();
  const url = new URL(h.link('打开快捷指令').href);
  assert.equal(url.searchParams.get('input'), 'clipboard');
  assert.equal(url.searchParams.has('text'), false);
  assert.deepEqual(h.copies, [JSON.stringify(oldPacket)]);
  assert.deepEqual([...h.context.__monitor.state.appleExport.ids], ['old-1']);
});

test('blank shortcut name blocks launch and declined confirmation does not mark', async () => {
  const blank = harness(packet);
  blank.input.value = '   ';
  await blank.button('📲').click();
  assert.equal(blank.window.location.href, '');
  assert.equal(blank.link('打开快捷指令'), undefined);
  assert.deepEqual(blank.calls.map(call => call.action), ['packet']);
  const declined = harness(packet, { confirm: false });
  await declined.button('📲').click();
  await declined.button('✅').click();
  assert.deepEqual(declined.calls.map(call => call.action), ['packet']);
});

test('failed copy invalidates previous export and cannot be marked', async () => {
  const h = harness(packet, { clipboardOk: false });
  await h.button('📲').click();
  await h.link('打开快捷指令').click();
  assert.deepEqual([...h.context.__monitor.state.appleExport.ids], ['old-1']);
  await h.button('📋').click();
  assert.equal(h.link('打开快捷指令'), undefined);
  await h.button('复制 JSON').click();
  assert.match(h.elements.get('editor-modal-notice').textContent, /复制到剪贴板失败/);
  assert.equal(h.context.__monitor.state.appleExport, null);
  await h.button('✅').click();
  assert.deepEqual(h.calls.map(call => call.action), ['packet', 'packet']);
});

test('modal reopen invalidates a pending clipboard result', async () => {
  let finishCopy;
  const h = harness({ items: [{ id: 'old-1', summary: '牛肉面'.repeat(300) }] }, {
    clipboardWrite: () => new Promise(resolve => { finishCopy = resolve; })
  });
  await h.button('📲').click();
  const pendingCopy = h.button('复制数据包').click();
  h.context.__monitor.openAppleSyncModal();
  finishCopy();
  await pendingCopy;
  assert.equal(h.context.__monitor.state.appleExport, null);
  assert.equal(h.link('打开快捷指令'), undefined);
});

test('empty history packet explains how to retry a specific previously marked date', async () => {
  const h = harness({ items: [] });
  await h.button('📲').click();
  const notice = h.elements.get('editor-modal-notice').textContent;
  assert.match(notice, /页面顶部选定需要补写的日期/);
  assert.match(notice, /取消勾选“仅包含尚未写回过的记录”/);
  assert.equal(h.context.__monitor.state.appleExport, null);
});

test('reopening Apple modal invalidates previous export confirmation', async () => {
  const h = harness(packet);
  await h.button('📲').click();
  await h.link('打开快捷指令').click();
  h.context.__monitor.openAppleSyncModal();
  assert.equal(h.context.__monitor.state.appleExport, null);
  const mark = h.elements.get('editor-modal-body').querySelectorAll('button').find(el => el.textContent?.startsWith('✅'));
  await mark.click();
  assert.deepEqual(h.calls.map(call => call.action), ['packet']);
});

test('inline Apple sync switches in meals and daily tables dispatch set-sync-status', async () => {
  const h = harness(packet);
  h.context.__monitor.renderMealsTable();
  const mealSwitch = h.elements.get('table-body').querySelectorAll('input').find(el => el.getAttribute('role') === 'switch');
  assert.ok(mealSwitch, '逐餐明细表应提供 Apple 同步开关');
  assert.equal(mealSwitch.checked, true);
  await mealSwitch.change(false);
  assert.equal(h.calls[0].action, 'set-sync-status');
  assert.deepEqual([...h.calls[0].ids], ['m-1']);
  assert.equal(h.calls[0].synced, false);
  assert.equal(h.calls[0].queueWhenUnsynced, true);

  // Daily row switch toggles all records on that day
  h.calls.length = 0;
  h.elements.get('table-body').replaceChildren();
  h.context.__monitor.state.data = {
    selectedUser: { userId: '12345', pendingAppleSync: [], unsyncedCounts: { total: 1 } },
    daily: [{
      day: '2026-11-15', mealCount: 1, calories: 520, proteinG: 35, carbsG: 50, fatG: 15,
      weightKg: 71.2, bodyFatPct: 19.0, appleSynced: false, appleVitalSyncedAt: null, appleVitalQueued: false,
      hasVitalSyncData: true, appleMealsSyncableCount: 1, appleMealsSyncedCount: 1, appleMealsQueuedCount: 0,
      appleWritebackTotal: 2, appleWritebackSyncedCount: 1, appleWritebackSynced: false
    }],
    meals: []
  };
  h.context.__monitor.renderDailyTable();
  const daySwitch = h.elements.get('table-body').querySelectorAll('input').find(el => el.getAttribute('role') === 'switch');
  assert.ok(daySwitch, '每日健康记录表应提供当日 Apple 同步开关');
  assert.equal(daySwitch.checked, false);
  await daySwitch.change(true);
  assert.equal(h.calls[0].action, 'set-sync-status');
  assert.deepEqual([...h.calls[0].days], ['2026-11-15']);
  assert.equal(h.calls[0].synced, true);
  assert.equal(h.calls[0].removeFromQueue, true);

  // Batch status buttons in Apple sync modal
  h.calls.length = 0;
  h.context.__monitor.renderAppleSyncModalContent();
  await h.button('批量标记为已同步').click();
  assert.equal(h.calls[0].action, 'set-sync-status');
  assert.equal(h.calls[0].synced, true);
  await h.button('批量设为未同步').click();
  assert.equal(h.calls[1].action, 'set-sync-status');
  assert.equal(h.calls[1].synced, false);
  assert.equal(h.calls[1].queueWhenUnsynced, true);

  // Edit meal modal switch toggles appleSynced & clears queueApple mutually exclusively
  h.calls.length = 0;
  h.context.__monitor.openMealModal({
    mode: 'edit',
    meal: {
      id: 'm-1', day: '2026-11-15', mealType: 'lunch', summary: '牛肉饭',
      calories: 520, proteinG: 35, carbsG: 50, fatG: 15,
      loggedAt: Date.parse('2026-11-15T12:00:00+08:00'), appleSyncedAt: null, appleQueued: true
    }
  });
  const modalInputs = h.elements.get('editor-modal-body').querySelectorAll('input');
  const syncedSwitch = modalInputs.find(el => el.name === 'appleSynced');
  const queueCheck = modalInputs.find(el => el.name === 'queueApple');
  assert.equal(syncedSwitch.checked, false);
  assert.equal(queueCheck.checked, true);
  await syncedSwitch.change(true);
  assert.equal(queueCheck.checked, false, '开启已同步应自动取消入队勾选');
  const saveMealBtn = h.elements.get('editor-modal-foot').querySelectorAll('button').find(el => el.textContent === '保存修改');
  await saveMealBtn.click();
  assert.equal(h.calls[0].appleSynced, true);
  assert.equal(h.calls[0].queueApple, false);
});
