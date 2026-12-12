import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "../src/server.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listen(server) {
  return new Promise((resolve, reject) => {
    if (server.listening) {
      resolve(server.address().port);
      return;
    }
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function until(fn) {
  let lastError;
  for (let i = 0; i < 300; i += 1) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await sleep(5);
  }
  throw lastError || new Error("until() timed out after 300 attempts");
}

function asList(body, keys) {
  if (Array.isArray(body)) return body;
  for (const key of keys) {
    if (Array.isArray(body?.[key])) return body[key];
  }
  return [];
}

const MEMORY_KEYS = ["items", "facts", "list", "memories", "memory"];
const KNOWLEDGE_KEYS = ["items", "entries", "list", "knowledge"];
const SEARCH_KEYS = ["messages", "items", "results", "list", "turns"];
const REMINDER_KEYS = ["items", "reminders", "list"];
const BACKUP_KEYS = ["backups", "items", "list"];

function messageText(message) {
  if (typeof message === "string") return message;
  if (Array.isArray(message)) {
    return message
      .map((segment) => {
        if (typeof segment === "string") return segment;
        if (segment?.type === "text") return segment.data?.text ?? "";
        return "";
      })
      .join("");
  }
  return "";
}

const at = (qq) => ({ type: "at", data: { qq: String(qq) } });
const text = (value) => ({ type: "text", data: { text: value } });

function groupMessageEvent(message, { groupId = 10003, userId = 20002, role = "member" } = {}) {
  return {
    post_type: "message",
    message_type: "group",
    sub_type: "normal",
    self_id: 10001,
    group_id: groupId,
    user_id: userId,
    sender: { nickname: `用户${userId}`, role },
    message_id: Math.floor(Math.random() * 1_000_000),
    time: Math.floor(Date.now() / 1000),
    message,
    raw_message: messageText(message)
  };
}

function pickBackupFileName(backups) {
  for (const item of backups) {
    if (typeof item === "string" && item.endsWith(".qqbak.enc")) return item;
    if (item && typeof item === "object") {
      for (const key of ["fileName", "filename", "name", "file", "path"]) {
        const value = item[key];
        if (typeof value === "string" && value.endsWith(".qqbak.enc")) return value;
      }
      const serialized = JSON.stringify(item);
      const match = /([^"\\/]+\.qqbak\.enc)/.exec(serialized);
      if (match) return match[1];
    }
  }
  return null;
}

async function setupApp(t, extraOptions = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "qqbot-new-features-"));

  const sentMessages = [];
  const modelRequests = [];

  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      sendJson(res, 200, { data: [{ id: "deepseek-chat" }] });
      return;
    }
    const raw = await readRequestBody(req);
    let body = {};
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
    }
    if (url.pathname.endsWith("/get_login_info")) {
      sendJson(res, 200, { status: "ok", retcode: 0, data: { user_id: 10001, nickname: "Bot" } });
      return;
    }
    if (url.pathname.endsWith("/get_forward_msg")) {
      sendJson(res, 200, {
        status: "ok",
        retcode: 0,
        data: {
          messages: [
            {
              sender: { nickname: "甲", user_id: 20001 },
              message: [{ type: "text", data: { text: "转发里的关键信息" } }]
            }
          ]
        }
      });
      return;
    }
    if (url.pathname.endsWith("/send_group_msg") || url.pathname.endsWith("/send_private_msg")) {
      sentMessages.push({ action: url.pathname.replace(/^\//, ""), body });
      sendJson(res, 200, { status: "ok", retcode: 0, data: { message_id: 999 } });
      return;
    }
    if (url.pathname.endsWith("/chat/completions")) {
      modelRequests.push(body);
      sendJson(res, 200, {
        choices: [{ message: { content: "好的，测试回复" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      });
      return;
    }
    sendJson(res, 404, { status: "failed", retcode: 1404, data: null });
  });

  const upstreamPort = await listen(upstream);
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

  const app = await createApplication({
    dataDir,
    initialPassword: "test-pass-123",
    bilibiliAutoStart: false,
    douyinAutoStart: false,
    checkinAutoStart: false,
    subscriptionAutoStart: false,
    scheduledChatAutoStart: false,
    serverStatusAutoStart: false,
    operationsAutoStart: false,
    gameCalendarAutoStart: false,
    healthPlannerAutoStart: false,
    worldsCommentaryAutoStart: false,
    remindersAutoStart: false,
    autoBackupAutoStart: false,
    webSummaryOptions: {
      fetchPage: async (url) => ({
        url,
        content: "<article><h1>测试文章</h1><p>这是一篇用于总结测试的网页正文。</p></article>"
      })
    },
    ...extraOptions
  });

  const appPort = await listen(app.server);
  const base = `http://127.0.0.1:${appPort}`;

  const loginResponse = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Request": "1" },
    body: JSON.stringify({ username: "admin", password: "test-pass-123" })
  });
  const loginBody = await loginResponse.text();
  assert.equal(loginResponse.status, 200, `login failed: ${loginBody}`);
  const rawCookies =
    typeof loginResponse.headers.getSetCookie === "function"
      ? loginResponse.headers.getSetCookie()
      : [loginResponse.headers.get("set-cookie")];
  const cookie = rawCookies
    .filter(Boolean)
    .map((entry) => entry.split(";")[0].trim())
    .join("; ");
  assert.ok(cookie.includes("qqbot_session="), "login must set a session cookie");

  async function api(method, path, body, options = {}) {
    const { auth = "full" } = options;
    const headers = {};
    if (auth === "full") {
      headers.Cookie = cookie;
      headers["X-Admin-Request"] = "1";
    } else if (auth === "cookie") {
      headers.Cookie = cookie;
    }
    if (method !== "GET" || body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const raw = await response.text();
    let parsed = raw;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = raw;
    }
    return { status: response.status, headers: response.headers, body: parsed, text: raw };
  }

  async function postEvent(event) {
    const response = await fetch(`${base}/onebot/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${app.store.config.webhookToken}`
      },
      body: JSON.stringify(event)
    });
    const raw = await response.text();
    assert.ok(response.status < 400, `onebot event rejected: ${response.status} ${raw}`);
    return { status: response.status, text: raw };
  }

  const configResponse = await api("PUT", "/api/config", {
    enabled: true,
    botId: "10001",
    onebotUrl: upstreamUrl,
    deepseekUrl: upstreamUrl,
    deepseekKey: "sk-test",
    webSearchEnabled: false,
    cooldownSeconds: 0,
    allowedGroups: ["10003"],
    allowedPrivateUsers: ["10002"],
    welcomeEnabled: true,
    welcomeTemplate: "欢迎 {{user}} 入群!",
    pokeEnabled: true,
    longTermMemoryEnabled: true,
    knowledgeBaseEnabled: true,
    groupContextWindowEnabled: true,
    customCommandsEnabled: true,
    webSummaryEnabled: true,
    forwardReadingEnabled: true
  });
  assert.equal(configResponse.status, 200, `config update failed: ${configResponse.text}`);

  t.after(async () => {
    try {
      if (typeof app.stop === "function") await app.stop();
    } catch {
      // ignore shutdown errors from optional services
    }
    await closeServer(app.server);
    await closeServer(upstream);
    await rm(dataDir, { recursive: true, force: true });
  });

  return {
    app,
    dataDir,
    base,
    upstreamUrl,
    sentMessages,
    modelRequests,
    cookie,
    api,
    postEvent,
    until
  };
}

test("鉴权校验与 HTTP API 全功能 CRUD / 搜索 / 导出", async (t) => {
  const ctx = await setupApp(t);
  const { api } = ctx;

  for (const path of [
    "/api/memory",
    "/api/knowledge",
    "/api/reminders",
    "/api/custom-commands",
    "/api/backup/settings",
    "/api/conversations/search"
  ]) {
    const response = await api("GET", path, undefined, { auth: "none" });
    assert.equal(response.status, 401, `unauthenticated GET ${path} should be 401`);
  }

  const missingHeader = await api(
    "POST",
    "/api/memory",
    { scopeType: "group", scopeId: "10003", content: "缺少头部的记忆", botId: "10001" },
    { auth: "cookie" }
  );
  assert.equal(missingHeader.status, 403, "POST without X-Admin-Request should be 403");

  // ---- 长期记忆 CRUD ----
  const groupFact = await api("POST", "/api/memory", {
    scopeType: "group",
    scopeId: "10003",
    content: "群规测试",
    botId: "10001"
  });
  assert.equal(groupFact.status, 201);
  const groupFactId = groupFact.body?.item?.id ?? groupFact.body?.id;
  assert.ok(groupFactId, "created group fact should expose an id");

  const userFact = await api("POST", "/api/memory", {
    scopeType: "user",
    scopeId: "10002",
    content: "用户偏好测试",
    botId: "10001"
  });
  assert.equal(userFact.status, 201);
  assert.ok(userFact.body?.item?.id ?? userFact.body?.id, "created user fact should expose an id");

  const memoryList = await api("GET", "/api/memory?botId=10001");
  assert.equal(memoryList.status, 200);
  const memoryItems = asList(memoryList.body, MEMORY_KEYS);
  assert.equal(memoryItems.length, 2);
  assert.equal(memoryList.body?.total ?? memoryItems.length, 2);

  const filtered = await api("GET", "/api/memory?scopeType=group&query=%E7%BE%A4%E8%A7%84");
  assert.equal(filtered.status, 200);
  assert.equal(asList(filtered.body, MEMORY_KEYS).length, 1);

  assert.equal((await api("DELETE", `/api/memory/${groupFactId}`)).status, 200);
  assert.equal((await api("DELETE", `/api/memory/${groupFactId}`)).status, 404);

  // ---- 知识库 CRUD ----
  const knowledge = await api("POST", "/api/knowledge", {
    scopeId: "10003",
    title: "报销流程",
    tags: "财务",
    content: "找行政领表"
  });
  assert.equal(knowledge.status, 201);
  const knowledgeId = knowledge.body?.item?.id ?? knowledge.body?.id;
  assert.ok(knowledgeId, "created knowledge entry should expose an id");

  const knowledgeList = await api("GET", "/api/knowledge?scopeId=10003");
  assert.equal(knowledgeList.status, 200);
  assert.ok(
    asList(knowledgeList.body, KNOWLEDGE_KEYS).some((item) => item.title === "报销流程")
  );

  const knowledgeUpdate = await api("PUT", `/api/knowledge/${knowledgeId}`, {
    content: "找行政领表并盖章"
  });
  assert.equal(knowledgeUpdate.status, 200);
  assert.equal(knowledgeUpdate.body?.item?.content, "找行政领表并盖章");

  assert.equal((await api("DELETE", `/api/knowledge/${knowledgeId}`)).status, 200);

  // ---- 提醒 CRUD ----
  const reminder = await api("POST", "/api/reminders", {
    targetType: "group",
    groupId: "10003",
    userId: "10002",
    time: "5分钟后",
    content: "开会"
  });
  assert.equal(reminder.status, 201);
  const reminderId = reminder.body?.item?.id ?? reminder.body?.id;
  assert.ok(reminderId, "created reminder should expose an id");

  const reminderList = await api("GET", "/api/reminders");
  assert.equal(reminderList.status, 200);
  assert.equal(asList(reminderList.body, REMINDER_KEYS).length, 1);

  assert.equal((await api("DELETE", `/api/reminders/${reminderId}`)).status, 200);

  // ---- 自定义指令 ----
  const rules = [
    {
      id: "r1",
      trigger: "/规则",
      matchType: "exact",
      actionType: "reply",
      content: "请文明发言",
      groups: [],
      allowPrivate: true,
      cooldownSeconds: 0,
      enabled: true
    }
  ];
  assert.equal((await api("PUT", "/api/custom-commands", { rules })).status, 200);
  const rulesList = await api("GET", "/api/custom-commands");
  assert.equal(rulesList.status, 200);
  assert.equal(asList(rulesList.body, ["rules"]).length, 1);

  // ---- 会话搜索与导出 ----
  const promptText = "请帮我记住周五的会议时间";
  const replyText = "已记录周五的会议时间";
  const conversations = ctx.app.bot?.conversations;
  assert.ok(conversations, "app.bot.conversations should be available");

  try {
    const started = conversations.begin({
      scope: "group",
      scopeType: "group",
      groupId: "10003",
      userId: "20002",
      botId: "10001",
      model: "deepseek-chat",
      prompt: promptText,
      messages: [{ role: "user", content: promptText }]
    });
    const turnId = started && typeof started === "object" ? started.id ?? started.turnId : started;
    conversations.finish(turnId, {
      status: "ok",
      reply: replyText,
      content: replyText
    });
  } catch {
    // seeding via the internal API failed; the event pipeline below is authoritative
  }

  const findHits = async () => {
    const response = await api("GET", `/api/conversations/search?query=${encodeURIComponent(promptText)}`);
    assert.equal(response.status, 200);
    return asList(response.body, SEARCH_KEYS);
  };

  let hits = await findHits();
  if (hits.length === 0) {
    await ctx.postEvent(groupMessageEvent([at(10001), text(promptText)]));
    await ctx.until(() => ctx.modelRequests.length > 0);
    await ctx.until(async () => (await findHits()).length > 0);
    hits = await findHits();
  }
  assert.ok(hits.length >= 1, "conversation search should find the seeded turn");

  const candidateIds = [];
  for (const hit of hits) {
    if (!hit || typeof hit !== "object") continue;
    const direct =
      hit.conversationId ??
      hit.conversation_id ??
      hit.threadId ??
      hit.thread_id ??
      hit.convId ??
      hit.sessionId;
    if (direct) candidateIds.push(direct);
    if (hit.id) candidateIds.push(hit.id);
    for (const value of Object.values(hit)) {
      if (typeof value === "string" && /^[a-f0-9-]{36}$/.test(value)) candidateIds.push(value);
    }
  }
  assert.ok(candidateIds.length > 0, "search hit should expose a conversation identifier");

  let conversationId = null;
  let markdown = null;
  for (const candidate of [...new Set(candidateIds)]) {
    const attempt = await api("GET", `/api/conversations/${candidate}/export?format=markdown`);
    if (attempt.status === 200) {
      conversationId = candidate;
      markdown = attempt;
      break;
    }
  }
  assert.ok(conversationId, "one of the search hits should map to an exportable conversation");

  assert.match(markdown.headers.get("content-type") || "", /text\/markdown/);
  assert.ok(markdown.text.includes(promptText), "markdown export should contain the prompt");
  assert.ok(
    markdown.text.includes(replyText) || markdown.text.includes("好的，测试回复"),
    "markdown export should contain the reply"
  );

  const jsonExport = await api("GET", `/api/conversations/${conversationId}/export?format=json`);
  assert.equal(jsonExport.status, 200);
  assert.match(jsonExport.headers.get("content-type") || "", /application\/json/);
  const jsonBody = JSON.parse(jsonExport.text);
  assert.ok(Array.isArray(jsonBody.turns), "json export should expose a turns array");
});

test("定时自动备份、在线解密校验与离线恢复约束 API", async (t) => {
  const ctx = await setupApp(t);
  const { api } = ctx;

  const settings = await api("PUT", "/api/backup/settings", {
    enabled: true,
    intervalHours: 12,
    keepCount: 5,
    passphrase: "backup-secret-123"
  });
  assert.equal(settings.status, 200);
  assert.equal(settings.body?.settings?.passphraseConfigured, true);

  const run = await api("POST", "/api/backup/run", {});
  assert.equal(run.status, 200);

  const list = await api("GET", "/api/backup/list");
  assert.equal(list.status, 200);
  const backups = asList(list.body, BACKUP_KEYS);
  assert.ok(backups.length >= 1, "backup list should contain at least one entry");
  const fileName = pickBackupFileName(backups);
  assert.ok(fileName, "backup list should expose a .qqbak.enc file name");

  const wrongInspect = await api("POST", "/api/backup/inspect", {
    fileName,
    backupPassword: "wrong-password"
  });
  assert.equal(wrongInspect.status, 400);

  const inspect = await api("POST", "/api/backup/inspect", {
    fileName,
    backupPassword: "backup-secret-123"
  });
  assert.equal(inspect.status, 200);
  assert.equal(inspect.body?.ok, true);
  assert.ok(inspect.body?.info, "inspect should return backup info");
  assert.ok(inspect.body.info.filesCount >= 1);

  const wrongRestore = await api("POST", "/api/backup/restore", {
    currentPassword: "not-the-password",
    backupPassword: "backup-secret-123",
    fileName
  });
  assert.equal(wrongRestore.status, 400);

  const restore = await api("POST", "/api/backup/restore", {
    currentPassword: "test-pass-123",
    backupPassword: "backup-secret-123",
    fileName
  });
  assert.equal(restore.status, 409);
  assert.match(JSON.stringify(restore.body), /离线恢复命令/);
});

test("Bot 消息与事件端到端：入群欢迎、戳一戳、记忆、知识库、短时上下文、自定义指令、读网页与合并转发", async (t) => {
  const ctx = await setupApp(t);
  const { api, sentMessages, modelRequests } = ctx;

  const groupMessages = () =>
    sentMessages.filter((entry) => entry.action === "send_group_msg");
  const groupSentTexts = () => groupMessages().map((entry) => messageText(entry.body?.message));
  const waitForGroupMessageAfter = (index) =>
    ctx.until(() => groupMessages().length > index);

  // ---- 入群欢迎 ----
  await ctx.postEvent({
    post_type: "notice",
    notice_type: "group_increase",
    sub_type: "approve",
    self_id: 10001,
    group_id: 10003,
    user_id: 20005,
    operator_id: 20005,
    time: Math.floor(Date.now() / 1000)
  });
  await ctx.until(() => groupSentTexts().some((value) => value.includes("欢迎 20005 入群!")));

  // ---- 戳一戳 ----
  const beforePoke = groupMessages().length;
  await ctx.postEvent({
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    self_id: 10001,
    group_id: 10003,
    user_id: 20002,
    target_id: 10001,
    time: Math.floor(Date.now() / 1000)
  });
  await waitForGroupMessageAfter(beforePoke);

  // ---- 长期记忆 ----
  const beforeMemory = groupMessages().length;
  await ctx.postEvent(groupMessageEvent([text("/记住 我喜欢乌龙茶")]));
  await waitForGroupMessageAfter(beforeMemory);
  const modelBeforeMemoryAsk = modelRequests.length;
  await ctx.postEvent(groupMessageEvent([at(10001), text("我喜欢喝什么")]));
  await ctx.until(() => modelRequests.length > modelBeforeMemoryAsk);
  const memoryRequest = JSON.stringify(modelRequests.slice(modelBeforeMemoryAsk));
  assert.ok(memoryRequest.includes("【长期记忆】"), "prompt should include long-term memory section");
  assert.ok(memoryRequest.includes("我喜欢乌龙茶"), "prompt should include the remembered fact");

  // ---- 知识库 ----
  const beforeKnowledge = groupMessages().length;
  await ctx.postEvent(groupMessageEvent([text("/知识库 添加 门禁卡|在三楼前台领取")], { role: "admin" }));
  await waitForGroupMessageAfter(beforeKnowledge);
  const modelBeforeKnowledgeAsk = modelRequests.length;
  await ctx.postEvent(groupMessageEvent([at(10001), text("门禁卡在哪领")]));
  await ctx.until(() => modelRequests.length > modelBeforeKnowledgeAsk);
  const knowledgeRequest = JSON.stringify(modelRequests.slice(modelBeforeKnowledgeAsk));
  assert.ok(knowledgeRequest.includes("在三楼前台领取"), "prompt should include knowledge base answer");

  // ---- 短时群上下文 ----
  await ctx.postEvent(groupMessageEvent([text("今晚吃铜锅涮肉")]));
  await sleep(20);
  const modelBeforeContextAsk = modelRequests.length;
  await ctx.postEvent(groupMessageEvent([at(10001), text("刚才大家讨论吃什么")]));
  await ctx.until(() => modelRequests.length > modelBeforeContextAsk);
  const contextRequest = JSON.stringify(modelRequests.slice(modelBeforeContextAsk));
  assert.ok(contextRequest.includes("今晚吃铜锅涮肉"), "prompt should include recent group context");

  // ---- 自定义指令 ----
  const rules = [
    {
      id: "faq",
      trigger: "/faq",
      matchType: "exact",
      actionType: "reply",
      content: "常见问题解答",
      groups: ["10003"],
      allowPrivate: true,
      cooldownSeconds: 0,
      enabled: true
    },
    {
      id: "translate",
      trigger: "/翻译",
      matchType: "prefix",
      actionType: "ai_prompt",
      content: "请翻译成日语：{{input}}",
      groups: ["10003"],
      allowPrivate: true,
      cooldownSeconds: 0,
      enabled: true
    }
  ];
  assert.equal((await api("PUT", "/api/custom-commands", { rules })).status, 200);

  const beforeFaq = modelRequests.length;
  const faqMessageIndex = groupMessages().length;
  await ctx.postEvent(groupMessageEvent([text("/faq")]));
  await waitForGroupMessageAfter(faqMessageIndex);
  assert.ok(
    groupSentTexts().some((value) => value.includes("常见问题解答")),
    "exact command should send its configured reply"
  );
  await sleep(20);
  assert.equal(modelRequests.length, beforeFaq, "exact reply command should not call the model");

  const beforeTranslate = modelRequests.length;
  await ctx.postEvent(groupMessageEvent([text("/翻译 hello")]));
  await ctx.until(() => modelRequests.length > beforeTranslate);
  const translateRequest = JSON.stringify(modelRequests.slice(beforeTranslate));
  assert.ok(translateRequest.includes("请翻译成日语：hello"), "ai_prompt command should forward rendered prompt");

  // ---- 读网页 ----
  const beforeWeb = groupMessages().length;
  const modelBeforeWeb = modelRequests.length;
  await ctx.postEvent(groupMessageEvent([text("/读网页 https://example.com/demo")]));
  await ctx.until(() => modelRequests.length > modelBeforeWeb && groupMessages().length > beforeWeb);
  const webModelText = JSON.stringify(modelRequests.slice(modelBeforeWeb));
  assert.ok(webModelText.includes("这是一篇用于总结测试的网页正文"), "web summary should pass extracted page body to model");
  const webReplySegments = groupMessages().slice(beforeWeb).flatMap((entry) =>
    Array.isArray(entry.body?.message) ? entry.body.message : []
  );
  assert.ok(
    webReplySegments.some((seg) => seg?.type === "image")
      || groupSentTexts().slice(beforeWeb).some((value) =>
        value.includes("这是一篇") || value.includes("测试文章") || value.includes("好的，测试回复")
      ),
    "web summary should send rendered card image or text summary"
  );

  // ---- 合并转发 ----
  const modelBeforeForward = modelRequests.length;
  await ctx.postEvent(
    groupMessageEvent([
      at(10001),
      { type: "forward", data: { id: "fw123" } },
      text("总结一下")
    ])
  );
  await ctx.until(() => modelRequests.length > modelBeforeForward);
  const forwardRequest = JSON.stringify(modelRequests.slice(modelBeforeForward));
  assert.ok(forwardRequest.includes("转发里的关键信息"), "prompt should include forwarded message content");
});
