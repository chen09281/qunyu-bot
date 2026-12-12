<script setup>
import { computed, nextTick, provide, ref, watch } from 'vue';
import { consoleKey, pageNames, useConsole } from './composables/useConsole';
import AdminSetupPanel from './components/AdminSetupPanel.vue';
import LoginPanel from './components/LoginPanel.vue';
import OverviewPanel from './components/OverviewPanel.vue';
import ConnectionPanel from './components/ConnectionPanel.vue';
import ModelPanel from './components/ModelPanel.vue';
import TavernPanel from './components/TavernPanel.vue';
import WhitelistPanel from './components/WhitelistPanel.vue';
import LiveTasksPanel from './components/LiveTasksPanel.vue';
import LogsPanel from './components/LogsPanel.vue';
import ChatsPanel from './components/ChatsPanel.vue';
import SecurityPanel from './components/SecurityPanel.vue';
import PluginsPanel from './components/PluginsPanel.vue';
import WorkspaceIcon from './components/WorkspaceIcon.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';
import AccountsPanel from './components/AccountsPanel.vue';
import LimitedWorkspacePanel from './components/LimitedWorkspacePanel.vue';
import MyAccountPanel from './components/MyAccountPanel.vue';

const c = useConsole();
provide(consoleKey, c);
const menuOpen = ref(false), menuButton = ref(null);
function closeMenu(restoreFocus = false) {
  menuOpen.value = false;
  if (restoreFocus) nextTick(() => menuButton.value?.focus());
}
function navigate(page) {
  c.navigate(page);
  closeMenu(menuOpen.value);
}
watch(() => [c.state.page, c.state.authenticated], () => closeMenu());
const pluginNames = { music: '音乐点播', links: '链接解析', checkin: '每日签到', subscriptions: '订阅推送', 'scheduled-chat': '定时聊天', 'game-calendar': '游戏兑换码与日历', fun: '群聊娱乐工坊', 'health-planner': '健康饮食管家', worlds: '世界赛实时解说', tavern: '酒馆 (SillyTavern)', 'custom-commands': '自定义指令', 'knowledge-memory': '记忆·知识与提醒', 'automation-events': '群管·上下文与多模态' };
const roleNavigation = {
  owner: ['overview', 'connection', 'model', 'tavern', 'live', 'whitelist', 'plugins', 'chats', 'logs', 'accounts'],
  admin: ['overview', 'operation', 'tavern', 'live', 'whitelist', 'plugins', 'logs'],
  maintainer: ['overview', 'operation', 'connection', 'live', 'logs'],
  operator: ['overview', 'operation', 'live'],
  viewer: ['overview']
};
const roleLabels = {
  owner: '主账户',
  admin: '业务管理员',
  maintainer: '运维专员',
  operator: '运营员',
  viewer: '只读成员'
};
const canAccess = page => (roleNavigation[c.state.role] || []).includes(page);
const navigation = computed(() => roleNavigation[c.state.role] || roleNavigation.viewer);
</script>

<template>
  <div v-if="!c.state.ready" class="login-wrap" role="status">正在载入控制台…</div>
  <AdminSetupPanel v-else-if="c.state.adminSetupRequired" />
  <LoginPanel v-else-if="!c.state.authenticated" />
  <div v-else id="app-view" class="shell">
    <aside class="sidebar" :class="{ 'menu-open': menuOpen }" @keydown.esc="closeMenu(true)">
      <div class="sidebar-heading">
        <a class="brand" href="/#overview"><img src="/favicon.svg" alt="" width="40" height="40"><span>群屿 <small>QQ BOT CONSOLE</small></span></a>
        <button ref="menuButton" class="mobile-menu secondary" type="button" :aria-expanded="menuOpen" aria-controls="workspace-navigation" @click="menuOpen = !menuOpen"><WorkspaceIcon :name="menuOpen ? 'close' : 'menu'" />{{ menuOpen ? '收起' : '菜单' }}</button>
      </div>
      <div id="workspace-navigation" class="workspace-navigation">
        <button class="workspace-status" @click="navigate('overview')"><span class="workspace-status-dot" :class="{ running: (c.state.role === 'owner' ? c.state.config.enabled : c.state.workspaceStatus?.enabled) }"></span><span><b>{{ (c.state.role === 'owner' ? c.state.config.enabled : c.state.workspaceStatus?.enabled) ? '机器人已启用' : '机器人已暂停' }}</b><small>{{ (c.state.role === 'owner' ? c.state.config.enabled : c.state.workspaceStatus?.enabled) ? '响应已授权的群聊与私聊' : '前往概览，准备下一次回应' }}</small></span><WorkspaceIcon name="arrow" /></button>
        <div class="nav-label">工作空间</div>
        <nav aria-label="主导航">
          <button v-for="page in navigation" :key="page" class="nav-item" :class="{ active: c.state.page === page }" :aria-current="c.state.page === page ? 'page' : undefined" @click="navigate(page)">
            <WorkspaceIcon :name="page" />{{ pageNames[page] }}<span v-if="c.state.page === page" class="nav-active-mark" aria-hidden="true"></span>
          </button>
        </nav>
        <div class="sidebar-bottom">
          <div v-if="c.state.role === 'owner'" class="mini-note"><span class="dot"></span> 独立部署 · 数据自持</div>
          <a v-if="c.state.role === 'owner'" class="nav-item" href="/health-monitor/" target="_blank" rel="noopener"><WorkspaceIcon name="healthPlanner" />健康监看 ↗</a>
          <button v-if="c.state.role === 'owner'" class="nav-item" :class="{ active: c.state.page === 'security' }" @click="navigate('security')"><WorkspaceIcon name="security" />账号安全</button>
          <button v-if="c.state.role !== 'owner'" class="nav-item" :class="{ active: c.state.page === 'my-account' }" @click="navigate('my-account')"><WorkspaceIcon name="security" />我的账号</button>
          <button id="logout" class="nav-item" :disabled="c.state.busy.logout" @click="c.logout"><WorkspaceIcon name="logout" />退出登录</button>
        </div>
      </div>
    </aside>
    <main>
      <header class="topbar"><div class="breadcrumbs"><span class="breadcrumb">工作空间</span><span class="slash">/</span><button v-if="c.state.pluginDetail" class="breadcrumb-link" @click="navigate('plugins')">插件</button><span v-else class="current-page">{{ c.pageTitle }}</span><template v-if="c.state.pluginDetail"><span class="slash">/</span><span class="current-page">{{ pluginNames[c.state.pluginDetail] }}</span></template></div><div class="topbar-right"><button v-if="canAccess('connection')" class="connection-pill" :class="{ online: c.state.napcat?.qq?.state === 'online' }" :title="c.state.napcat?.qq?.detail" @click="c.navigate('connection')"><span class="connection-indicator" aria-hidden="true"></span>{{ c.state.napcat?.qq?.label || '正在检测 QQ' }}</button><span class="refresh-status">{{ c.state.refreshMessage }}</span><button class="account-button" :aria-label="c.state.role === 'owner' ? '管理账号安全' : '我的账号'" @click="c.navigate(c.state.role === 'owner' ? 'security' : 'my-account')"><span class="avatar">{{ Array.from(c.state.adminUsername || '管')[0].toUpperCase() }}</span><span>{{ c.state.adminUsername || '管理员' }}<small>{{ roleLabels[c.state.role] || '只读成员' }}</small></span></button></div></header>
      <div class="content">
        <LimitedWorkspacePanel v-if="c.state.role !== 'owner' && ['overview', 'operation'].includes(c.state.page)" />
        <MyAccountPanel v-else-if="c.state.role !== 'owner' && c.state.page === 'my-account'" />
        <OverviewPanel v-else-if="c.state.role === 'owner' && c.state.page === 'overview'" />
        <ConnectionPanel v-else-if="canAccess('connection') && c.state.page === 'connection'" />
        <ModelPanel v-else-if="c.state.role === 'owner' && c.state.page === 'model'" />
        <TavernPanel v-else-if="canAccess('tavern') && c.state.page === 'tavern'" />
        <WhitelistPanel v-else-if="canAccess('whitelist') && c.state.page === 'whitelist'" />
        <LiveTasksPanel v-else-if="canAccess('live') && c.state.page === 'live'" />
        <PluginsPanel v-else-if="canAccess('plugins') && c.state.page === 'plugins'" />
        <LogsPanel v-else-if="canAccess('logs') && c.state.page === 'logs'" />
        <ChatsPanel v-else-if="c.state.role === 'owner' && c.state.page === 'chats'" />
        <SecurityPanel v-else-if="c.state.role === 'owner' && c.state.page === 'security'" />
        <AccountsPanel v-else-if="c.state.role === 'owner' && c.state.page === 'accounts'" />
      </div>
      <footer><b>群屿</b><span>·</span>少一点打扰，多一点帮助。<span class="footer-right">QUNYU WORKSPACE</span></footer>
    </main>
  </div>
  <div v-if="c.state.toast" id="toast" class="toast" :class="{ error: c.state.toast.error }" role="status">{{ c.state.toast.message }}</div>
  <ConfirmDialog v-if="c.state.confirmation" />
</template>
