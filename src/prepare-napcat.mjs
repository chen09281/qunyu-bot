import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openStore, token, writePrivate } from './config.mjs';
import { quarantineCorruptFile } from './security.mjs';

function readJSON(path) {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    quarantineCorruptFile(path);
    return {};
  }
}
const NAPCAT_BYPASS_PROFILES = Object.freeze({
  full: Object.freeze({ hook: true, window: true, module: true, process: true, container: true, js: true }),
  minimal: Object.freeze({ hook: true, window: false, module: false, process: false, container: true, js: false }),
  off: Object.freeze({ hook: false, window: false, module: false, process: false, container: false, js: false })
});
const NAPCAT_DEFAULTS = Object.freeze({
  fileLog: false, consoleLog: true, fileLogLevel: 'debug', consoleLogLevel: 'info',
  packetBackend: 'auto', packetServer: '', o3HookMode: 0
});
const MACHINE_ID_RE = /^[0-9a-f]{32}$/;

function resolveO3HookMode(raw = process.env.NAPCAT_O3_HOOK_MODE) {
  if (raw === 0 || raw === '0') return 0;
  if (raw === 1 || raw === '1') return 1;
  return NAPCAT_DEFAULTS.o3HookMode;
}

export function resolveNapcatBypass(raw = process.env.NAPCAT_BYPASS_MODE) {
  const mode = String(raw ?? '').trim().toLowerCase();
  if (mode === 'minimal') return { ...NAPCAT_BYPASS_PROFILES.minimal };
  if (mode === 'off') return { ...NAPCAT_BYPASS_PROFILES.off };
  return { ...NAPCAT_BYPASS_PROFILES.full };
}

export function resolveNapcatMode(raw = process.env.UBUNTU_NAPCAT_MODE) {
  const mode = String(raw ?? '').trim().toLowerCase();
  if (mode === 'host' || mode === 'remote') return mode;
  return 'docker';
}

/** 为 NapCat 持久化独立的 32 位十六进制 machine-id，避免多台部署共享镜像层默认 ID。 */
export function ensureNapcatMachineId(dataDir) {
  const napcatDir = join(resolve(dataDir), 'napcat');
  mkdirSync(napcatDir, { recursive: true, mode: 0o700 });
  const path = join(napcatDir, 'machine-id');
  let stat = null;
  try { stat = lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat) {
    if (stat.isSymbolicLink()) throw new Error('NapCat machine-id 不能是符号链接');
    if (stat.isDirectory()) throw new Error('NapCat machine-id 路径是目录而非文件，请删除 data/napcat/machine-id 目录后重新初始化');
    const existing = readFileSync(path, 'utf8').trim().toLowerCase();
    if (MACHINE_ID_RE.test(existing)) {
      if (readFileSync(path, 'utf8') !== `${existing}\n`) {
        const tmp = `${path}.tmp`;
        writeFileSync(tmp, `${existing}\n`, { mode: 0o644 });
        chmodSync(tmp, 0o644);
        renameSync(tmp, path);
      } else {
        chmodSync(path, 0o644);
      }
      return { path, machineId: existing, created: false };
    }
  }
  const machineId = randomBytes(16).toString('hex');
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${machineId}\n`, { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, path);
  return { path, machineId, created: true };
}

export async function prepareNapcat(dataDir, initialPassword = '', options = {}) {
  dataDir = resolve(dataDir);
  const store = await openStore(dataDir, initialPassword);
  const configDir = join(dataDir, 'napcat', 'config');
  for (const dir of [configDir, join(dataDir, 'napcat', 'qq'), join(dataDir, 'napcat', 'plugins'), join(dataDir, 'media')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { path: machineIdPath, machineId } = ensureNapcatMachineId(dataDir);
  const o3HookMode = resolveO3HookMode(options.o3HookMode);
  const bypassConfig = resolveNapcatBypass(options.bypassMode);
  const napcatMode = resolveNapcatMode(options.napcatMode);
  // 清理遗留的 Docker 默认网卡指纹（02-42- 对应 02:42:ac）或跨模式切换时的旧设备指纹，让 QQ 按当前真实网卡重算 machine-info
  const msfMachineInfo = join(dataDir, 'napcat', 'qq', 'global', 'nt_data', 'msf', 'machine-info');
  const modeStampPath = join(dataDir, 'napcat', '.runtime-mode');
  const modeStampLink = existsSync(modeStampPath) && lstatSync(modeStampPath).isSymbolicLink();
  const prevMode = !modeStampLink && existsSync(modeStampPath) ? readFileSync(modeStampPath, 'utf8').trim() : '';
  // 仅在 Docker 模式、跨运行模式切换或显式要求时清理持久化在 MMKV 中的历史 O3 状态，避免宿主机常驻服务在无关后台部署时被清空热缓存
  const shouldPurgeO3 = Boolean(options.purgeO3Cache) || napcatMode !== 'host' || prevMode !== 'host';
  if (shouldPurgeO3) {
    const mmkvDir = join(dataDir, 'napcat', 'qq', 'global', 'nt_data', 'mmkv');
    for (const o3File of ['nt_mmkv_o3', 'nt_mmkv_o3.crc']) {
      try { rmSync(join(mmkvDir, o3File), { force: true }); } catch {}
    }
  }
  const staleDockerMac = existsSync(msfMachineInfo) && !lstatSync(msfMachineInfo).isSymbolicLink() && readFileSync(msfMachineInfo, 'latin1').includes('02-42-');
  if (staleDockerMac || (prevMode && prevMode !== napcatMode)) {
    try { rmSync(msfMachineInfo, { force: true }); } catch {}
  }
  if (!modeStampLink) {
    try { writeFileSync(modeStampPath, `${napcatMode}\n`, { mode: 0o600 }); } catch {}
  }
  const backup = join(dataDir, 'config.before-napcat.json');
  if (!existsSync(backup)) writePrivate(backup, store.config);
  const napcatFiles = new Set(['napcat.json', ...readdirSync(configDir).filter(file => /^napcat_\d+\.json$/.test(file))]);
  for (const file of napcatFiles) {
    const path = join(configDir, file), current = readJSON(path);
    const bypass = current.bypass && typeof current.bypass === 'object' ? current.bypass : {};
    writePrivate(path, {
      ...NAPCAT_DEFAULTS,
      ...current,
      fileLog: false,
      o3HookMode,
      bypass: { ...bypass, ...bypassConfig }
    });
  }
  const webuiPath = join(configDir, 'webui.json'), webui = readJSON(webuiPath);
  const napcatToken = webui.token || store.config.napcatToken || token();
  const onebotToken = store.config.onebotToken || token();
  if (napcatMode === 'remote') {
    if (!store.config.onebotToken) store.save({ onebotToken });
    return { dataDir, configDir, backup, machineIdPath, machineId, napcatMode, bypass: bypassConfig, o3HookMode };
  }
  const hostGateway = String(options.hostGateway || process.env.UBUNTU_DOCKER_GATEWAY || '172.18.0.1').trim() || '172.18.0.1';
  const expectedBind = String(process.env.EXPECTED_BIND || '0.0.0.0').trim();
  const expectedPort = /^\d+$/.test(String(process.env.EXPECTED_PORT || '')) ? Number(process.env.EXPECTED_PORT) : 3080;
  const hostEventTarget = expectedBind && expectedBind !== '0.0.0.0' ? expectedBind : '127.0.0.1';
  const listenHost = napcatMode === 'host' ? hostGateway : '0.0.0.0';
  const eventUrl = napcatMode === 'host' ? `http://${hostEventTarget}:${expectedPort}/onebot/events` : 'http://qq-bot:3080/onebot/events';
  writePrivate(webuiPath, { ...webui, host: listenHost, port: 6099, token: napcatToken, loginRate: webui.loginRate || 3 });
  const httpServer = { name: 'qunyu-http', enable: true, host: listenHost, port: 3000, enableCors: false, enableWebsocket: false, messagePostFormat: 'array', token: onebotToken, debug: false };
  const httpClient = { name: 'qunyu-events', enable: true, url: eventUrl, messagePostFormat: 'array', reportSelfMessage: false, token: store.config.webhookToken, debug: false };
  const files = new Set(['onebot11.json', ...readdirSync(configDir).filter(file => /^onebot11_\d+\.json$/.test(file))]);
  for (const file of files) {
    const path = join(configDir, file), current = readJSON(path), network = current.network || {};
    writePrivate(path, {
      ...current,
      network: {
        websocketServers: [], websocketClients: [], ...network,
        httpServers: [...(network.httpServers || []).filter(item => item.name !== httpServer.name && Number(item.port) !== 3000), httpServer],
        httpClients: [...(network.httpClients || []).filter(item => item.name !== httpClient.name && item.url !== httpClient.url && item.url !== 'http://qq-bot:3080/onebot/events'), httpClient]
      }
    });
  }
  const serviceHost = napcatMode === 'host' ? hostGateway : 'napcat';
  store.save({ napcatUrl: `http://${serviceHost}:6099`, napcatToken, onebotUrl: `http://${serviceHost}:3000`, onebotToken });
  return { dataDir, configDir, backup, machineIdPath, machineId, napcatMode, bypass: bypassConfig, o3HookMode };
}
