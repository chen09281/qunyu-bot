<script setup>
import { inject, onMounted } from 'vue';
import { consoleKey } from '../composables/useConsole';
const c = inject(consoleKey);

const MAX_BACKUP_BYTES = 25 * 1024 * 1024;

function formatBeijing(value) {
  if (!value) return '尚未执行';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '尚未执行';
  return date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  return `${(size / 1024).toFixed(1)} KB`;
}

function selectServerBackup(name) {
  const target = c.state.backupRestore;
  target.fileName = name;
  target.backupBase64 = '';
  target.selectedFileLabel = '';
  target.inspectResult = null;
}

function onServerBackupChange() {
  if (c.state.backupRestore.fileName) {
    c.state.backupRestore.backupBase64 = '';
    c.state.backupRestore.selectedFileLabel = '';
    c.state.backupRestore.inspectResult = null;
  }
}

async function onSelectBackupFile(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  if (file.size > MAX_BACKUP_BYTES) {
    c.notify('备份文件不能超过 25 MiB', true);
    event.target.value = '';
    return;
  }
  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunk = 8192;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    const target = c.state.backupRestore;
    target.backupBase64 = btoa(binary);
    target.selectedFileLabel = file.name;
    target.fileName = '';
    target.inspectResult = null;
  } catch (err) {
    c.notify('读取备份文件失败', true);
  } finally {
    event.target.value = '';
  }
}

onMounted(() => {
  void c.loadAutoBackup();
});
</script>

<template>
  <section id="page-security" class="page">
    <div class="page-heading"><div><span class="eyebrow">KEEP YOUR CONSOLE PRIVATE</span><h1>管理账号安全<span class="title-dot">.</span></h1><p class="muted">当前账号 {{ c.state.adminUsername }} · 管理密码、两步验证与登录手机号。</p></div></div>
    <div class="two-columns settings-columns security-grid">
      <form class="card panel form-panel" @submit.prevent="c.changePassword">
        <h2>修改管理密码</h2>
        <p class="muted">修改密码后所有已登录设备都需要重新登录。</p>
        <label>当前密码<input v-model="c.state.password.currentPassword" type="password" autocomplete="current-password" required maxlength="256"></label>
        <label>新密码<input v-model="c.state.password.newPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="256"><small>至少 8 个字符，修改后需要重新登录。</small></label>
        <label>确认新密码<input v-model="c.state.password.confirmPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="256"></label>
        <p v-if="c.state.passwordError" class="error-text" role="alert">{{ c.state.passwordError }}</p>
        <button class="primary" type="submit" :disabled="c.state.busy.password">{{ c.state.busy.password ? '更新中…' : '更新密码' }}</button>
      </form>

      <article id="security-totp-card" class="card panel form-panel">
        <div class="panel-heading">
          <h2>两步验证（TOTP MFA）</h2>
          <span class="pill" :class="{ on: c.state.totpEnabled }">{{ c.state.totpEnabled ? '已启用' : '未启用' }}</span>
        </div>
        <p class="muted">使用 Microsoft / Google Authenticator、1Password 等身份验证器生成 6 位动态验证码，防止密码泄露后被直接登录。</p>

        <template v-if="!c.state.totpEnabled">
          <div v-if="!c.state.totpSetup.secret" class="form-actions">
            <button id="totp-start-btn" class="primary" type="button" :disabled="c.state.busy.totp" @click="c.startTotpSetup">{{ c.state.busy.totp ? '生成中…' : '生成绑定二维码' }}</button>
          </div>
          <form v-else class="totp-form" @submit.prevent="c.enableTotp">
            <div class="totp-qr-wrap">
              <img class="totp-qr" :src="c.state.totpSetup.qrDataUrl" width="180" height="180" alt="TOTP 绑定二维码">
              <div class="totp-secret-copy">
                <small>无法扫码时可手动输入密钥（SHA1 · 30 秒）：</small>
                <code class="totp-secret">{{ c.state.totpSetup.secret }}</code>
              </div>
            </div>
            <label>当前管理密码<input v-model="c.state.totpSetup.currentPassword" type="password" autocomplete="current-password" required maxlength="256"></label>
            <label>6 位动态验证码<input v-model="c.state.totpSetup.code" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="8" placeholder="例如 123456"></label>
            <div class="form-actions">
              <button class="primary" type="submit" :disabled="c.state.busy.totp">{{ c.state.busy.totp ? '验证中…' : '确认启用两步验证' }}</button>
              <button class="secondary" type="button" :disabled="c.state.busy.totp" @click="c.startTotpSetup">刷新二维码</button>
            </div>
          </form>
        </template>

        <template v-else>
          <div v-if="c.state.totpSetup.recoveryCodes.length" class="callout" role="status">
            <b>请立即保存以下一次性恢复码</b>
            <p>手机丢失或更换时，每个恢复码可替代动态验证码使用一次；刷新页面后将不再显示：</p>
            <div class="recovery-grid"><code v-for="code in c.state.totpSetup.recoveryCodes" :key="code">{{ code }}</code></div>
          </div>
          <form class="totp-form" @submit.prevent="c.disableTotp">
            <label>当前管理密码<input v-model="c.state.totpDisable.currentPassword" type="password" autocomplete="current-password" required maxlength="256"></label>
            <label>动态验证码或恢复码<input v-model="c.state.totpDisable.code" type="text" autocomplete="one-time-code" required maxlength="32" placeholder="6 位数字或恢复码"></label>
            <button class="secondary danger-btn" type="submit" :disabled="c.state.busy.totp">{{ c.state.busy.totp ? '处理中…' : '关闭两步验证' }}</button>
          </form>
        </template>
        <p class="footnote">若设备与恢复码全部丢失，服务器管理员可运行 <code>npm run reset-password</code> 重置密码并解除两步验证。</p>
      </article>

      <article id="security-phone-card" class="card panel form-panel">
        <div class="panel-heading"><h2>短信验证码登录</h2><span class="pill" :class="{ on: c.state.phoneSecurity.maskedPhone }">{{ c.state.phoneSecurity.maskedPhone ? '已绑定' : '未绑定' }}</span></div>
        <p v-if="c.state.phoneSecurity.maskedPhone" class="muted">当前绑定：{{ c.state.phoneSecurity.maskedPhone }}</p>
        <p v-else class="muted">验证手机号后，可使用短信验证码登录当前管理员账号。</p>
        <template v-if="c.state.phoneSecurity.available">
          <form class="totp-form" @submit.prevent="c.savePhone">
            <label>{{ c.state.phoneSecurity.maskedPhone ? '新手机号' : '手机号' }}<input v-model="c.state.phoneSecurity.phone" type="tel" inputmode="tel" autocomplete="tel" required maxlength="20" placeholder="手机号或 +86…"></label>
            <label>当前管理密码<input v-model="c.state.phoneSecurity.currentPassword" type="password" autocomplete="current-password" required maxlength="256"></label>
            <div class="form-actions"><button class="secondary" type="button" :disabled="c.state.busy.phoneSend || c.state.phoneSecurity.countdown > 0" @click="c.sendPhoneCode">{{ c.state.busy.phoneSend ? '发送中…' : (c.state.phoneSecurity.countdown > 0 ? `${c.state.phoneSecurity.countdown} 秒后重试` : '发送绑定验证码') }}</button></div>
            <label>短信验证码<input v-model="c.state.phoneSecurity.code" type="text" inputmode="numeric" autocomplete="one-time-code" required minlength="6" maxlength="6" pattern="[0-9]{6}" placeholder="6 位数字"></label>
            <label v-if="c.state.totpEnabled">动态验证码或恢复码<input v-model="c.state.phoneSecurity.totpCode" type="text" autocomplete="one-time-code" required maxlength="32"></label>
            <button class="primary" type="submit" :disabled="c.state.busy.phoneSave">{{ c.state.busy.phoneSave ? '验证中…' : (c.state.phoneSecurity.maskedPhone ? '确认更换手机号' : '确认绑定手机号') }}</button>
          </form>
        </template>
        <p v-else class="muted">短信服务暂未启用，请先配置短信服务。</p>
        <form v-if="c.state.phoneSecurity.maskedPhone" class="totp-form phone-unbind" @submit.prevent="c.removePhone">
          <h3>解绑手机号</h3>
          <label>当前管理密码<input v-model="c.state.phoneSecurity.removePassword" type="password" autocomplete="current-password" required maxlength="256"></label>
          <label v-if="c.state.totpEnabled">动态验证码或恢复码<input v-model="c.state.phoneSecurity.removeTotpCode" type="text" autocomplete="one-time-code" required maxlength="32"></label>
          <button class="secondary danger-btn" type="submit" :disabled="c.state.busy.phoneRemove">{{ c.state.busy.phoneRemove ? '处理中…' : '解绑手机号' }}</button>
        </form>
        <p v-if="c.state.phoneSecurity.error" class="error-text" role="alert">{{ c.state.phoneSecurity.error }}</p>
        <p v-if="c.state.phoneSecurity.notice" class="phone-notice" role="status">{{ c.state.phoneSecurity.notice }}</p>
      </article>

      <form id="security-retention-card" class="card panel form-panel" @submit.prevent="c.saveRetentionDays">
        <h2>聊天记录保留策略</h2>
        <p class="muted">设置自动清理周期。后台每小时按北京时间清理超出保留天数的历史消息并执行数据库空间整理。</p>
        <label>自动保留天数<input id="retention-days-input" v-model="c.state.retentionDays" type="number" min="0" max="3650" required><small>填 0 表示长期保留；填 1–3650 表示仅保留最近 N 天记录。如需立即手工清理，请前往「聊天记录」页面。</small></label>
        <button class="primary" type="submit" :disabled="c.state.busy.retention">{{ c.state.busy.retention ? '保存中…' : '保存保留策略' }}</button>
      </form>

      <form id="security-backup-card" class="card panel form-panel" @submit.prevent="c.exportEncryptedBackup">
        <h2>在线导出加密备份</h2>
        <p class="muted">打包全部配置、凭证、聊天数据库、签到与订阅状态，并用 <code>AES-256-GCM</code> 加密为 <code>.qqbak.enc</code> 文件下载到本机。</p>
        <label>当前管理密码<input id="backup-current-password" v-model="c.state.backupExport.currentPassword" type="password" autocomplete="current-password" required maxlength="256"></label>
        <label>备份加密口令<input id="backup-passphrase" v-model="c.state.backupExport.backupPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="256"><small>至少 8 个字符；恢复时需使用相同口令：<code>npm run restore -- 备份文件 口令</code></small></label>
        <button class="primary" type="submit" :disabled="c.state.busy.backup">{{ c.state.busy.backup ? '加密打包中…' : '导出加密备份' }}</button>
      </form>

      <article id="security-autobackup-card" class="card panel form-panel">
        <div class="panel-heading">
          <h2>定时自动加密备份</h2>
          <span class="pill" :class="{ on: c.state.autoBackup.settings.enabled }">{{ c.state.autoBackup.settings.enabled ? '已启用' : '未启用' }}</span>
        </div>
        <p class="muted">后台按设定间隔自动生成加密备份并保留最近若干份，口令仅在服务器端用于加密，不会回显。</p>
        <form class="totp-form" @submit.prevent="c.saveAutoBackupSettings">
          <label class="check-label"><input v-model="c.state.autoBackup.settings.enabled" type="checkbox"> 启用定时自动备份</label>
          <label>备份间隔（小时）<input v-model.number="c.state.autoBackup.settings.intervalHours" type="number" min="1" max="720" required></label>
          <label>保留份数<input v-model.number="c.state.autoBackup.settings.keepCount" type="number" min="1" max="30" required></label>
          <label>自动备份口令<input v-model="c.state.autoBackup.settings.passphrase" type="password" autocomplete="new-password" maxlength="256" :placeholder="c.state.autoBackup.settings.passphraseConfigured ? '已设置自动备份口令，留空保持不变' : '至少 8 个字符'"></label>
          <div class="form-actions">
            <button class="primary" type="submit" :disabled="c.state.busy.autoBackup">{{ c.state.busy.autoBackup ? '保存中…' : '保存自动备份设置' }}</button>
            <button class="secondary" type="button" :disabled="c.state.busy.autoBackupRun" @click="c.runManualAutoBackup">{{ c.state.busy.autoBackupRun ? '备份中…' : '立即备份一次' }}</button>
          </div>
        </form>
        <div class="callout">
          <p><b>上次备份：</b>{{ c.state.autoBackup.settings.lastBackupAt ? new Date(c.state.autoBackup.settings.lastBackupAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "尚未执行" }}</p>
          <p v-if="c.state.autoBackup.settings.lastBackupFile"><b>文件：</b><code>{{ c.state.autoBackup.settings.lastBackupFile }}</code></p>
          <p v-if="c.state.autoBackup.settings.lastError" class="error-text">{{ c.state.autoBackup.settings.lastError }}</p>
        </div>
        <div v-if="c.state.autoBackup.backups.length" class="backup-list">
          <div v-for="item in c.state.autoBackup.backups" :key="item.name" class="backup-row">
            <div class="backup-meta">
              <b>{{ item.name }}</b>
              <small>{{ formatSize(item.bytes) }} · {{ formatBeijing(item.mtimeMs) }}</small>
            </div>
            <button class="secondary" type="button" @click="selectServerBackup(item.name)">选择校验</button>
          </div>
        </div>
        <p v-else class="muted">暂无自动备份文件。</p>
      </article>

      <article id="security-restore-card" class="card panel form-panel">
        <h2>备份解密校验</h2>
        <p class="muted">选择服务器上已有的自动备份，或上传本机 <code>.qqbak.enc</code> 文件，使用备份口令校验清单。恢复需在服务器停止服务后执行。</p>
        <form class="totp-form" @submit.prevent="c.inspectBackup">
          <label>服务器已有备份
            <select v-model="c.state.backupRestore.fileName" @change="onServerBackupChange">
              <option value="">选择服务器已有自动备份…</option>
              <option v-for="item in c.state.autoBackup.backups" :key="item.name" :value="item.name">{{ item.name }}</option>
            </select>
          </label>
          <label>或上传本机备份文件
            <input type="file" accept=".enc,.qqbak.enc" @change="onSelectBackupFile">
            <small v-if="c.state.backupRestore.selectedFileLabel">已选择：{{ c.state.backupRestore.selectedFileLabel }}</small>
          </label>
          <label>备份口令<input v-model="c.state.backupRestore.backupPassword" type="password" autocomplete="new-password" maxlength="256"></label>
          <div class="form-actions">
            <button class="primary" type="submit" :disabled="c.state.backupRestore.inspecting || c.state.busy.backupInspect">{{ (c.state.backupRestore.inspecting || c.state.busy.backupInspect) ? '校验中…' : '解密校验清单' }}</button>
          </div>
        </form>
        <p class="muted">离线恢复：先停止机器人服务，再在服务器设置 <code>BACKUP_PASSWORD</code> 环境变量，运行 <code>npm run restore -- &lt;备份文件.qqbak.enc&gt; data</code>。恢复前另行保存当前数据目录；QQ 登录缓存和环境文件不在加密档案中。</p>
        <p v-if="c.state.backupRestore.error" class="error-text">{{ c.state.backupRestore.error }}</p>
        <div v-if="c.state.backupRestore.inspectResult" class="callout restore-preview">
          <p><b>备份创建时间：</b>{{ formatBeijing(c.state.backupRestore.inspectResult.createdAt) }}</p>
          <p><b>文件数量：</b>{{ c.state.backupRestore.inspectResult.filesCount }}</p>
          <ul v-if="c.state.backupRestore.inspectResult.entries && c.state.backupRestore.inspectResult.entries.length">
            <li v-for="entry in c.state.backupRestore.inspectResult.entries.slice(0, 30)" :key="entry.path">
              <code>{{ entry.path }}</code> · {{ formatSize(entry.bytes) }}
            </li>
          </ul>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.security-grid { gap: 22px; }
.totp-form { display: grid; gap: 14px; margin-top: 14px; }
.totp-qr-wrap { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; padding: 14px; border: 1px solid var(--line); border-radius: 12px; background: #fbfcfa; }
.totp-qr { border-radius: 8px; border: 1px solid var(--line); background: #fff; }
.totp-secret-copy { display: grid; gap: 6px; min-width: 0; flex: 1; }
.totp-secret { word-break: break-all; font-size: 12px; padding: 6px 8px; background: var(--soft); border-radius: 6px; color: var(--green); }
.recovery-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin-top: 10px; }
.recovery-grid code { text-align: center; padding: 6px 8px; background: #fff; border: 1px solid var(--line); border-radius: 6px; font-weight: 600; color: var(--ink); }
.danger-btn { color: var(--red); border-color: #e6c6c6; }
.danger-btn:hover { background: #fdf3f3; }
.backup-list { display: grid; gap: 8px; margin-top: 14px; }
.backup-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: #fbfcfa; }
.backup-meta { display: grid; gap: 4px; min-width: 0; }
.backup-meta b { font-size: 13px; word-break: break-all; }
.backup-meta small { color: var(--muted); font-size: 12px; }
.form-actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.check-label { display: flex; align-items: center; gap: 8px; }
.check-label input { width: auto; }
.restore-preview ul { margin: 10px 0 0; padding-left: 18px; display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
.restore-preview code { word-break: break-all; }
.phone-unbind { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--line); }
.phone-unbind h3 { margin: 0; font-size: 15px; }
.phone-notice { color: var(--green); font-size: 13px; }
</style>
