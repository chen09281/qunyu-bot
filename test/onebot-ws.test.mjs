import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createApplication } from '../src/server.mjs';
import { encodeWsFrame } from '../src/onebot-ws.mjs';

const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const closeServer = server => new Promise(resolve => {
  server.close(resolve);
  server.closeAllConnections();
});

function connectRawWs({ port, path = '/onebot/ws', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const key = randomBytes(16).toString('base64');
    let headBuf = Buffer.alloc(0);
    let upgraded = false;
    let frameBuf = Buffer.alloc(0);
    const messages = [];
    const pings = [];
    const waiters = [];

    const flushWaiters = () => {
      while (waiters.length && messages.length) {
        waiters.shift()(messages.shift());
      }
    };

    const parseServerFrames = chunk => {
      frameBuf = Buffer.concat([frameBuf, chunk]);
      while (frameBuf.length >= 2) {
        const opcode = frameBuf[0] & 0x0f;
        let len = frameBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (frameBuf.length < 4) return;
          len = frameBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (frameBuf.length < 10) return;
          len = Number(frameBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (frameBuf.length < offset + len) return;
        const payload = frameBuf.subarray(offset, offset + len);
        frameBuf = frameBuf.subarray(offset + len);
        if (opcode === 0x1) {
          messages.push(JSON.parse(payload.toString('utf8')));
          flushWaiters();
        } else if (opcode === 0x9) {
          pings.push(payload.toString('utf8'));
          socket.write(encodeWsFrame(0xA, payload, { mask: true }));
        } else if (opcode === 0xA) {
          pings.push(`pong:${payload.toString('utf8')}`);
        }
      }
    };

    socket.once('error', reject);
    socket.once('connect', () => {
      const extraHeaders = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      socket.write(
        `GET ${path} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${key}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n'
        + extraHeaders
        + '\r\n'
      );
    });

    socket.on('data', chunk => {
      if (upgraded) {
        parseServerFrames(chunk);
        return;
      }
      headBuf = Buffer.concat([headBuf, chunk]);
      const sepIdx = headBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) return;
      const headerText = headBuf.subarray(0, sepIdx).toString('utf8');
      const statusLine = headerText.split('\r\n')[0];
      const status = Number(/^HTTP\/1\.1\s+(\d{3})/.exec(statusLine)?.[1] || 0);
      const rest = headBuf.subarray(sepIdx + 4);
      if (status !== 101) {
        socket.destroy();
        resolve({ status, headers: headerText });
        return;
      }
      upgraded = true;
      if (rest.length) parseServerFrames(rest);
      resolve({
        status,
        socket,
        pings,
        sendJson(obj) {
          socket.write(encodeWsFrame(0x1, JSON.stringify(obj), { mask: true }));
        },
        sendFragmentedJson(obj) {
          const buf = Buffer.from(JSON.stringify(obj), 'utf8');
          const mid = Math.max(1, Math.floor(buf.length / 2));
          socket.write(encodeWsFrame(0x1, buf.subarray(0, mid), { mask: true, fin: false }));
          socket.write(encodeWsFrame(0x0, buf.subarray(mid), { mask: true, fin: true }));
        },
        nextMessage(timeoutMs = 3000) {
          if (messages.length) return Promise.resolve(messages.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('WS message timeout')), timeoutMs);
            timer.unref?.();
            waiters.push(msg => { clearTimeout(timer); res(msg); });
          });
        },
        close() {
          try { socket.write(encodeWsFrame(0x8, Buffer.from([0x03, 0xe8]), { mask: true })); } catch {}
          socket.end();
        }
      });
    });
  });
}

test('OneBot11 反向 WebSocket：鉴权、事件上报、分片帧、RPC echo 路由、跨机媒体中转与安全边界', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-ws-'));
  let now = Date.parse('2026-11-20T12:00:00+08:00');
  const app = await createApplication({
    dataDir: dir,
    initialPassword: 'test1234',
    napcatOptions: { now: () => now },
    onebotWsOptions: {
      now: () => now,
      napcatMediaDir: '/app/qqbot-media',
      inlineMaxBytes: 1024,
      mediaTtlMs: 60_000,
      pingIntervalMs: 60_000
    }
  });
  const port = await listen(app.server);
  const origin = `http://127.0.0.1:${port}`;
  app.onebotWs.publicOrigin = origin;
  app.store.save({ napcatToken: '', onebotToken: 'onebot-alt-token', consolePublicUrl: origin });
  const openClients = [];
  t.after(async () => {
    for (const c of openClients) { try { c.socket?.destroy(); } catch {} }
    app.onebotWs.close();
    app.bot.close();
    await closeServer(app.server);
    await rm(dir, { recursive: true, force: true });
  });

  // 1. 鉴权失败返回 401，未知路径返回 404
  const badAuth = await connectRawWs({ port, headers: { Authorization: 'Bearer wrong-token' } });
  assert.equal(badAuth.status, 401);
  const badPath = await connectRawWs({ port, path: '/other/ws', headers: { Authorization: `Bearer ${app.store.config.webhookToken}` } });
  assert.equal(badPath.status, 404);

  // 2. 支持 webhookToken Bearer 建连，以及分片帧事件分发
  const client = await connectRawWs({
    port,
    headers: { Authorization: `Bearer ${app.store.config.webhookToken}`, 'X-Self-ID': '123456789' }
  });
  openClients.push(client);
  assert.equal(client.status, 101);
  assert.equal(app.onebotWs.isConnected(), true);
  assert.equal(app.onebotWs.status().selfId, '123456789');

  client.sendFragmentedJson({
    post_type: 'message',
    message_type: 'group',
    self_id: 123456789,
    group_id: 10001,
    user_id: 20002,
    message_id: 42,
    message: [{ type: 'text', data: { text: 'hello via ws' } }]
  });
  const waitMsgDeadline = Date.now() + 1500;
  while (app.bot.stats.received < 1 && Date.now() < waitMsgDeadline) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(app.bot.stats.received, 1);
  assert.equal(app.bot.selfId, '123456789');

  // 3. 远程模式 status() 在未配置 WebUI 时仍通过反向 WS 准确判定在线
  const probePromise = app.napcat.status(true);
  const actions = new Set();
  for (let i = 0; i < 3; i++) {
    const req = await client.nextMessage();
    actions.add(req.action);
    if (req.action === 'get_group_list') {
      client.sendJson({ status: 'ok', retcode: 0, echo: req.echo, data: [] });
    }
    if (req.action === 'get_status') {
      client.sendJson({ status: 'ok', retcode: 0, echo: req.echo, data: { online: true, good: true } });
    } else if (req.action === 'get_login_info') {
      client.sendJson({ status: 'ok', retcode: 0, echo: req.echo, data: { user_id: 123456789, nickname: '家宽机器人' } });
    }
  }
  assert.deepEqual(actions, new Set(['get_group_list', 'get_status', 'get_login_info']));
  const remoteStatus = await probePromise;
  assert.equal(remoteStatus.qq.state, 'online');
  assert.equal(remoteStatus.onebot.transport, 'ws');
  assert.equal(remoteStatus.onebot.wsConnected, true);
  assert.equal(remoteStatus.account.userId, '123456789');
  assert.match(remoteStatus.qq.detail, /反向 WebSocket/);

  // 4. 跨机媒体适配：<= inlineMaxBytes 图片自动 base64://；视频与大文件签发临时 HMAC 下载链接
  const mediaJob = join(dir, 'media', 'job-1');
  await mkdir(mediaJob, { recursive: true });
  const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const bigVideo = Buffer.alloc(2048, 0x41);
  await writeFile(join(mediaJob, 'pic.png'), smallPng);
  await writeFile(join(mediaJob, 'clip.mp4'), bigVideo);
  const outsideSecret = join(dir, 'secret.txt');
  await writeFile(outsideSecret, 'TOP-SECRET');
  await symlink(outsideSecret, join(mediaJob, 'evil-link.mp4'));

  const sendPromise = app.bot.onebot('send_group_msg', {
    group_id: 10001,
    message: [
      { type: 'image', data: { file: 'file:///app/qqbot-media/job-1/pic.png' } },
      { type: 'video', data: { file: 'file:///app/qqbot-media/job-1/clip.mp4' } },
      { type: 'video', data: { file: pathToFileURL(join(mediaJob, 'evil-link.mp4')).href } }
    ]
  });
  const sendRpc = await client.nextMessage();
  assert.equal(sendRpc.action, 'send_group_msg');
  assert.equal(sendRpc.params.message[0].data.file, `base64://${smallPng.toString('base64')}`);
  const signedUrl = sendRpc.params.message[1].data.file;
  assert.match(signedUrl, new RegExp(`^${origin}/onebot/media/[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+/clip\\.mp4$`));
  // 符号链接目标逃逸出 media 目录，绝不签发临时链接也不内联
  assert.equal(sendRpc.params.message[2].data.file.startsWith('http://'), false);
  assert.equal(sendRpc.params.message[2].data.file.startsWith('base64://'), false);
  client.sendJson({ status: 'ok', retcode: 0, echo: sendRpc.echo, data: { message_id: 888 } });
  assert.deepEqual(await sendPromise, { message_id: 888 });

  // 验证临时签名下载接口（GET/HEAD 正常，篡改签名/过期返回 404）
  const headRes = await fetch(signedUrl, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-type'), 'video/mp4');
  assert.equal(headRes.headers.get('content-length'), '2048');
  const getRes = await fetch(signedUrl);
  assert.equal(getRes.status, 200);
  assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), bigVideo);

  const tamperedRes = await fetch(signedUrl.replace(/\.([A-Za-z0-9_-]+)\//, '.tampered-signature-value-00000000000000000000/'));
  assert.equal(tamperedRes.status, 404);

  now += 61_000;
  const expiredRes = await fetch(signedUrl);
  assert.equal(expiredRes.status, 404);

  // 5. RPC 超时正确分类为 timeout 并清理 pending 映射
  await assert.rejects(
    app.bot.onebot('slow_action', {}, app.store.config, 0.05),
    err => err.code === 'ONEBOT_FAILURE' && err.errorKind === 'timeout'
  );
  assert.equal(app.onebotWs.pending.size, 0);

  // 6. 实时 KickedOffLine 事件通过反向 WS 上报后触发 bot.onNapcatOfflineEvent 与即时状态核查
  let kickedSignals = 0;
  const origOfflineHandler = app.bot.onNapcatOfflineEvent;
  app.bot.onNapcatOfflineEvent = detail => {
    kickedSignals++;
    origOfflineHandler?.(detail);
  };
  client.sendJson({
    post_type: 'notice',
    notice_type: 'bot_offline',
    self_id: 123456789,
    tag: '下线通知',
    message: '你的账号当前登录已失效，请重新登录。'
  });
  // Drain slow_action frame first if queued, then answer real-time get_status / get_login_info probes
  let answeredProbes = 0;
  for (let i = 0; i < 4 && answeredProbes < 2; i++) {
    const m = await client.nextMessage();
    if (m.action === 'get_status') {
      client.sendJson({ status: 'ok', retcode: 0, echo: m.echo, data: { online: false, good: false } });
      answeredProbes++;
    } else if (m.action === 'get_login_info') {
      client.sendJson({ status: 'ok', retcode: 0, echo: m.echo, data: { user_id: 123456789, nickname: '家宽机器人' } });
      answeredProbes++;
    }
  }
  assert.equal(kickedSignals, 1);
  assert.equal(answeredProbes, 2);
  assert.match(app.napcat.context().lastOfflineEvent?.reason || '', /当前登录已失效/);
  const waitPendingDrain = Date.now() + 1000;
  while (app.onebotWs.pending.size > 0 && Date.now() < waitPendingDrain) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(app.onebotWs.pending.size, 0);

  // 7. 支持 access_token 查询参数建连并平滑接管旧连接；断开后更新离线状态
  const client2 = await connectRawWs({ port, path: '/onebot/ws?access_token=onebot-alt-token' });
  openClients.push(client2);
  assert.equal(client2.status, 101);
  assert.equal(app.onebotWs.isConnected(), true);
  client2.close();
  const waitCloseDeadline = Date.now() + 1500;
  while (app.onebotWs.isConnected() && Date.now() < waitCloseDeadline) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(app.onebotWs.isConnected(), false);
  const offlineStatus = await app.napcat.status(true);
  assert.equal(offlineStatus.qq.state, 'offline');
  assert.equal(offlineStatus.onebot.wsEverConnected, true);
  assert.match(offlineStatus.qq.label, /远程 NapCat 已断开/);
  client.close();
});
