import { modelConfig } from '../model-provider.mjs';
import { formatBeijingIso } from './store.mjs';
import {
  MEAL_LABELS,
  beijingDateParts,
  buildMealPlan,
  computeDailyTargets,
  fallbackEstimateMealText,
  formatMealTypeLabel,
  formatPlanText,
  inferCurrentMealSlot,
  mealSourceLabel,
  normalizeDislikes,
  normalizeMealRatios,
  normalizeMealTag,
  parseProfileArgs
} from './nutrition.mjs';
import { buildMealPlanCardHtml } from './card.mjs';
import { HealthPlannerHelpImage } from './help-image.mjs';
import { onebotFailureInfo } from '../onebot-errors.mjs';
import { buildWatchDailyReport, buildWatchAdvicePrompt, normalizeWatchAdvice, fallbackWatchAdvice } from './watch-report.mjs';
import { buildWatchReportCardHtml } from './watch-report-card.mjs';
import { priorDay } from './watch-day.mjs';

const groupAllowed = (config, group) => (Array.isArray(config.allowedGroups) ? config.allowedGroups : [])
  .some(item => String(typeof item === 'string' ? item : item?.id) === String(group));

const privateAllowed = (config, user) => Array.isArray(config.allowedPrivateUsers)
  && config.allowedPrivateUsers.includes(String(user));

function parseMinutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
}

function extractJsonObject(raw) {
  const cleaned = String(raw || '')
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

const MAX_BRIDGE_IMAGE_BYTES = 3 * 1024 * 1024;

function detectImageMime(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  const head = buffer.subarray(0, 6).toString('ascii');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  return null;
}

/** Decode and verify a bridge-uploaded base64 image using binary magic bytes rather than trusting MIME labels. */
function decodeBridgeImageBase64(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return { dataUrl: '' };
  if (raw.length > MAX_BRIDGE_IMAGE_BYTES * 2) {
    return { error: '图片体积超过 3 MiB 上限，请缩放后再试', status: 413 };
  }
  const stripped = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
  if (!stripped || stripped.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    return { error: '图片 Base64 编码无效，请重新选择图片' };
  }
  const buffer = Buffer.from(stripped, 'base64');
  if (!buffer.length || buffer.length > MAX_BRIDGE_IMAGE_BYTES) {
    return { error: '图片体积超过 3 MiB 上限，请缩放后再试', status: 413 };
  }
  const mime = detectImageMime(buffer);
  if (!mime) {
    return { error: '仅支持 JPEG、PNG、WebP 或 GIF 图片格式' };
  }
  return { dataUrl: `data:${mime};base64,${buffer.toString('base64')}` };
}

function normalizeFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const cleaned = typeof value === 'string' ? value.trim().replace(/,/g, '') : value;
  if (cleaned === '') return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export class HealthPlannerService {
  constructor(plannerStore, configStore, {
    onebot,
    log = () => {},
    cardRenderer = null,
    askModel = null,
    askVisionModel = null,
    prepareInputImages = null,
    now = Date.now
  } = {}) {
    this.plannerStore = plannerStore;
    this.configStore = configStore;
    this.onebot = onebot;
    this.log = log;
    this.cardRenderer = cardRenderer;
    this.askModel = askModel;
    this.askVisionModel = askVisionModel;
    this.prepareInputImages = prepareInputImages;
    this.now = now;
    this.helpImage = new HealthPlannerHelpImage(cardRenderer);
    this.controllers = new Set();
    this.timer = null;
    this.mealsRunning = false;
    this.watchJob = null;
    this.closed = false;
    this.watchRetries = new Map();
    this.manualWatchReports = new Set();
  }

  get settings() {
    return this.plannerStore.getSettings();
  }

  status() {
    return this.plannerStore.publicSummary();
  }

  configure(input) {
    return this.plannerStore.configure(input);
  }

  enabled() {
    return !this.closed && Boolean(this.configStore.config.enabled) && Boolean(this.settings.enabled);
  }

  async canReachMember(userId, groupId = '') {
    if (this.closed || !this.configStore.config.enabled || !this.settings.enabled) return false;
    const config = this.configStore.config;
    if (privateAllowed(config, userId)) return true;
    if (!groupId || !groupAllowed(config, groupId)) return false;
    try {
      const member = await this.onebot('get_group_member_info', { group_id: groupId, user_id: userId, no_cache: true });
      return String(member?.user_id) === String(userId) && String(member?.group_id) === String(groupId);
    } catch (error) {
      const now = this.now();
      if (!this.lastReachWarnAt || now - this.lastReachWarnAt > 300_000) {
        this.lastReachWarnAt = now;
        this.log('warn', `检查群 ${groupId} 成员 ${userId} 可达性失败：${error.message}`, { source: 'health_planner' });
      }
      return false;
    }
  }

  computeUserPlan(userId, { day = '', singleMealType = '' } = {}) {
    const user = this.plannerStore.getUser(userId);
    if (!user || !user.profile) return null;
    const today = day || beijingDateParts(this.now()).day;
    const appleDay = user.appleHealth?.days?.[today] || null;
    const targets = computeDailyTargets(user.profile, appleDay);
    const logsToday = user.mealLogs?.[today] || [];
    const plan = buildMealPlan(user.profile, targets, { day: today, logsToday });
    return { user, appleDay, plan, singleMealType };
  }

  async maybeEnhanceTip(user, plan, singleMealType = '') {
    if (!this.settings.aiMenuEnhance || !this.askModel) return '';
    if (!modelConfig(this.configStore.config, 'chat').deepseekKey) return '';
    const slotsText = (singleMealType ? [singleMealType] : ['breakfast', 'lunch', 'dinner'])
      .map(k => {
        const m = plan.meals[k];
        if (!m || m.status === 'logged') return '';
        return `${m.label}(${m.actual.calories}kcal/蛋白${m.actual.proteinG}g): ${m.items.map(i => `${i.name}${i.grams}g`).join('、')}`;
      })
      .filter(Boolean)
      .join('；');
    if (!slotsText) return '';
    const dislikesText = user.profile.dislikes?.length ? `，忌口：${user.profile.dislikes.join('、')}` : '';
    try {
      const tip = await this.askModel({
        purpose: 'health_menu_tip',
        maxTokens: 160,
        thinkingEnabled: false,
        messages: [
          {
            role: 'system',
            content: '你是专业营养搭配助手。请根据给定的食谱克重，用 1–2 句中文（不超过 65 字）给出实用的备餐或外食替换建议，禁止改变原有热量和蛋白质数字。'
          },
          {
            role: 'user',
            content: `目标：${plan.targets.goalLabel}，全天 ${plan.targets.targetCalories}kcal / 蛋白 ${plan.targets.proteinG}g${dislikesText}。今日安排：${slotsText}`
          }
        ]
      });
      return String(tip || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    } catch {
      return '';
    }
  }

  async renderPlanCardBuffer({ user, plan, appleDay, singleMealType = '', aiTip = '' }) {
    if (!this.settings.renderCard) return null;
    return this.renderCard(() => buildMealPlanCardHtml({
      userName: user.userName || `QQ ${user.userId}`, plan, appleDay, singleMealType, aiTip
    }));
  }

  async renderCard(buildHtml) {
    if (!this.cardRenderer?.available || this.closed) return null;
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      const { html, width, height } = buildHtml();
      return await this.cardRenderer.renderHtmlToPng({
        html,
        width,
        height,
        scale: 1,
        signal: controller.signal
      });
    } catch {
      return null;
    } finally {
      this.controllers.delete(controller);
    }
  }

  async buildPlanPayload(userId, { day = '', singleMealType = '', includeAiTip = true } = {}) {
    const computed = this.computeUserPlan(userId, { day, singleMealType });
    if (!computed) return null;
    const { user, appleDay, plan } = computed;
    const aiTip = includeAiTip ? await this.maybeEnhanceTip(user, plan, singleMealType) : '';
    const text = formatPlanText(user.userName || `QQ ${user.userId}`, plan, singleMealType)
      + (aiTip ? `\n\n✨ 搭配贴士：${aiTip}` : '');
    const imageBuffer = await this.renderPlanCardBuffer({ user, plan, appleDay, singleMealType, aiTip });
    return { user, appleDay, plan, aiTip, text, imageBuffer };
  }

  onboardUser(userId, { userName = '', groupId = '' }, argsText) {
    const existing = this.plannerStore.getUser(userId)?.profile || null;
    const profile = parseProfileArgs(argsText, existing);
    const user = this.plannerStore.upsertProfile(userId, { userName, groupId }, profile);
    return user;
  }

  updateUserDislikes(userId, text) {
    const user = this.plannerStore.getUser(userId);
    if (!user?.profile) throw new Error('请先发送「/健康 录入 ...」完成基础档案录入');
    const clean = String(text || '').trim();
    const dislikes = !clean || ['无', '清空', '没有', 'none'].includes(clean.toLowerCase()) ? [] : normalizeDislikes(clean);
    return this.plannerStore.upsertProfile(userId, {}, { ...user.profile, dislikes });
  }

  updateUserStyle(userId, dietStyle) {
    const user = this.plannerStore.getUser(userId);
    if (!user?.profile) throw new Error('请先发送「/健康 录入 ...」完成基础档案录入');
    return this.plannerStore.upsertProfile(userId, {}, { ...user.profile, dietStyle });
  }

  updateUserRatios(userId, nums) {
    const user = this.plannerStore.getUser(userId);
    if (!user?.profile) throw new Error('请先发送「/健康 录入 ...」完成基础档案录入');
    if (nums.length !== 3) throw new Error('格式：/健康 比例 <早> <中> <晚>，例如 /健康 比例 30 40 30');
    const mealRatios = normalizeMealRatios({ breakfast: nums[0], lunch: nums[1], dinner: nums[2] });
    return this.plannerStore.upsertProfile(userId, {}, { ...user.profile, mealRatios });
  }

  async estimateAndLogMeal({ event = null, userId, mealTypeHint = '', textDescription = '', imageUrls = [], inlineImages = [] }) {
    const user = this.plannerStore.getUser(userId);
    if (!user?.profile) throw new Error('请先发送「/健康 录入 男/女 年龄 身高 体重 [减脂/维持/增肌]」录入档案后再记餐');
    const { day, hour, minute } = beijingDateParts(this.now());
    const explicitTag = normalizeMealTag(mealTypeHint);
    const resolvedSlot = explicitTag || inferCurrentMealSlot(hour, minute);
    const resolvedSlotLabel = formatMealTypeLabel(resolvedSlot);

    let parsed = null;
    let source = 'text';

    if (imageUrls.length > 0 || inlineImages.length > 0) {
      if (!this.settings.aiFoodVision || this.configStore.config.imageRecognitionEnabled === false) {
        throw new Error('管理员已在后台关闭图片识图功能，可改用文字描述（例如：/记一餐 午餐 牛肉面一碗 550大卡）');
      }
      if (!this.askVisionModel || (imageUrls.length > 0 && !this.prepareInputImages)) {
        throw new Error('当前识图服务未就绪，请稍后再试或使用文字记录');
      }
      const images = inlineImages.length > 0
        ? inlineImages
        : (await this.prepareInputImages(imageUrls)).images;
      const rawJson = await this.askVisionModel({
        event,
        images,
        maxTokens: 700,
        prompt: [
          '请识别图中的食物，结合常见份量估算整餐总热量（kcal）以及蛋白质、碳水化合物、脂肪（g）。',
          textDescription ? `用户补充描述：「${textDescription}」。` : '',
          `餐次倾向：${resolvedSlotLabel}。`,
          '只返回严格的 JSON 对象，不要附加解释，格式：',
          '{"mealType":"breakfast|lunch|dinner","summary":"简短菜品名称与份量","calories":620,"proteinG":34.5,"carbsG":72,"fatG":18,"items":[{"name":"菜名","grams":180,"calories":300,"proteinG":25}]}'
        ].filter(Boolean).join('\n')
      });
      const obj = extractJsonObject(rawJson);
      if (!obj || !Number.isFinite(Number(obj.calories)) || Number(obj.calories) <= 0) {
        throw new Error('未能从图片中可靠解析出食物热量，请附带文字说明克重或菜名重试');
      }
      source = 'vision';
      parsed = {
        mealType: resolvedSlot,
        summary: String(obj.summary || textDescription || '拍照识别餐食').slice(0, 120),
        calories: Math.round(Number(obj.calories)),
        proteinG: Math.round(Number(obj.proteinG || 0) * 10) / 10,
        carbsG: Math.round(Number(obj.carbsG || 0) * 10) / 10,
        fatG: Math.round(Number(obj.fatG || 0) * 10) / 10,
        items: Array.isArray(obj.items) ? obj.items.slice(0, 10) : []
      };
    } else {
      const explicitNumbers = /\d{2,4}\s*(?:千卡|大卡|kcal|卡路里)/i.test(textDescription);
      if (!explicitNumbers && this.askModel && modelConfig(this.configStore.config, 'chat').deepseekKey) {
        try {
          const rawJson = await this.askModel({
            event,
            purpose: 'health_text_meal',
            maxTokens: 450,
            thinkingEnabled: false,
            messages: [
              {
                role: 'system',
                content: '你是营养分析助手。根据用户文字描述的食物与份量估算整餐热量（kcal）和蛋白质/碳水/脂肪（g）。只返回严格的 JSON 对象，不要其他说明：{"mealType":"breakfast|lunch|dinner","summary":"简短餐食描述","calories":550,"proteinG":30,"carbsG":65,"fatG":16,"items":[{"name":"食物","grams":150,"calories":250,"proteinG":20}]}'
              },
              { role: 'user', content: `餐次默认：${resolvedSlotLabel}；描述：${textDescription}` }
            ]
          });
          const obj = extractJsonObject(rawJson);
          if (obj && Number.isFinite(Number(obj.calories)) && Number(obj.calories) > 0) {
            source = 'ai_text';
            parsed = {
              mealType: resolvedSlot,
              summary: String(obj.summary || textDescription).slice(0, 120),
              calories: Math.round(Number(obj.calories)),
              proteinG: Math.round(Number(obj.proteinG || 0) * 10) / 10,
              carbsG: Math.round(Number(obj.carbsG || 0) * 10) / 10,
              fatG: Math.round(Number(obj.fatG || 0) * 10) / 10,
              items: Array.isArray(obj.items) ? obj.items.slice(0, 10) : []
            };
          }
        } catch {
          // Graceful fallback to deterministic estimator when AI fails.
        }
      }
      if (!parsed) {
        parsed = fallbackEstimateMealText(textDescription, resolvedSlot);
      }
    }
    parsed.mealType = resolvedSlot;

    const { log, appleSyncItem } = this.plannerStore.addMealLog(userId, day, { ...parsed, source }, true);
    const updatedPlan = this.computeUserPlan(userId, { day });
    return { log, appleSyncItem, updatedPlan };
  }

  // ---- Apple Health Bridge API ----

  ingestAppleHealth(bearerToken, payload) {
    const user = this.plannerStore.findUserByToken(bearerToken);
    if (!user) return { status: 401, body: { error: '同步令牌无效或已重置' } };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 400, body: { error: '请求体必须为 JSON 对象' } };
    }

    let day = beijingDateParts(this.now()).day;
    if (typeof payload.date === 'string' && payload.date.trim()) {
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(payload.date.trim());
      if (m) day = m[1];
    }

    const normalized = {
      steps: normalizeFiniteNumber(payload.steps),
      activeEnergyKcal: normalizeFiniteNumber(payload.activeEnergyKcal ?? payload.activeCalories),
      restingEnergyKcal: normalizeFiniteNumber(payload.restingEnergyKcal ?? payload.basalEnergyKcal),
      weightKg: normalizeFiniteNumber(payload.weightKg ?? payload.weight),
      bodyFatPct: normalizeFiniteNumber(payload.bodyFatPct),
      dietaryEnergyKcal: normalizeFiniteNumber(payload.dietaryEnergyKcal ?? payload.dietaryCalories),
      proteinG: normalizeFiniteNumber(payload.proteinG ?? payload.protein)
    };
    const hasMetric = Object.values(normalized).some(v => v !== undefined);
    if (!hasMetric) {
      return { status: 400, body: { error: '至少需要提供一个有效的健康字段（如 steps、activeEnergyKcal、weightKg）' } };
    }

    const dayMetrics = this.plannerStore.recordAppleHealth(user.userId, day, normalized);
    const targets = user.profile ? computeDailyTargets(user.profile, dayMetrics) : null;
    this.log('info', `已接收 Apple 健康同步数据（用户 ${user.userId}，日期 ${day}）`, {
      source: 'health_planner',
      userId: user.userId
    });
    return {
      status: 200,
      body: {
        ok: true,
        day,
        metrics: dayMetrics,
        dailyTargets: targets
      }
    };
  }

  pullPendingAppleNutrition(bearerToken, rawLimit = null) {
    const user = this.plannerStore.findUserByToken(bearerToken);
    if (!user) return { status: 401, body: { error: '同步令牌无效或已重置' } };
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      return { status: 400, body: { error: 'limit 必须为 1–100 的整数' } };
    }
    const items = this.plannerStore.pullPendingAppleSync(user.userId, limit).map(item => {
      if (!item || typeof item !== 'object') return item;
      const rawIso = typeof item.loggedAtIso === 'string' ? item.loggedAtIso.trim() : '';
      const parsedMs = rawIso ? Date.parse(rawIso) : NaN;
      const loggedAtIso = formatBeijingIso(parsedMs, item.day);
      return loggedAtIso && loggedAtIso !== item.loggedAtIso ? { ...item, loggedAtIso } : item;
    });
    return { status: 200, body: { ok: true, count: items.length, items } };
  }

  ackPendingAppleNutrition(bearerToken, payload) {
    const user = this.plannerStore.findUserByToken(bearerToken);
    if (!user) return { status: 401, body: { error: '同步令牌无效或已重置' } };
    const rawIds = payload?.ids;
    const ids = Array.isArray(rawIds)
      ? rawIds
      : typeof rawIds === 'string'
        ? rawIds.split(/[\s,]+/).filter(Boolean)
        : [];
    const acked = this.plannerStore.ackAppleSync(user.userId, ids);
    return {
      status: 200,
      body: { ok: true, acked, remaining: (user.pendingAppleSync || []).length }
    };
  }

  /**
   * Log a meal from the iPhone Shortcut quick-entry bridge (text and/or base64 image).
   * Returns flat top-level nutrition numbers so Apple Shortcuts can consume them directly.
   */
  async logMealFromBridge(bearerToken, payload) {
    const user = this.plannerStore.findUserByToken(bearerToken);
    if (!user) return { status: 401, body: { error: '同步令牌无效或已重置' } };
    if (!this.enabled()) return { status: 503, body: { error: '健康饮食管家功能当前已在后台暂停' } };
    if (!user.profile) {
      return { status: 400, body: { error: '请先在 QQ 发送「/健康 录入 男/女 年龄 身高 体重 [减脂/维持/增肌]」录入档案' } };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 400, body: { error: '请求体必须为 JSON 对象' } };
    }

    const rawMealType = typeof payload.mealType === 'string' ? payload.mealType.trim() : '';
    const mealTypeHint = ['auto', '自动', '自动判断', '自动判断当前餐次'].includes(rawMealType.toLowerCase()) ? '' : rawMealType;
    const textDescription = String(payload.text ?? payload.description ?? '').trim().slice(0, 500);
    const decodedImage = decodeBridgeImageBase64(payload.imageBase64);
    if (decodedImage.error) {
      return { status: decodedImage.status || 400, body: { error: decodedImage.error } };
    }
    const inlineImages = decodedImage.dataUrl ? [decodedImage.dataUrl] : [];
    if (!inlineImages.length && !textDescription) {
      return { status: 400, body: { error: '请提供食物描述（text）或食物照片（imageBase64）' } };
    }

    try {
      const { log, appleSyncItem, updatedPlan } = await this.estimateAndLogMeal({
        userId: user.userId,
        mealTypeHint,
        textDescription,
        inlineImages
      });
      const rem = updatedPlan.plan.remainingBudget;
      const sourceLabel = mealSourceLabel(log.source);
      const mealLabel = MEAL_LABELS[log.mealType] || log.mealType;
      const notificationText = `${mealLabel}：${log.summary}\n${log.calories} kcal ｜ 蛋白 ${log.proteinG}g（${sourceLabel}）\n今日剩余：${rem.calories} kcal ｜ 蛋白 ${rem.proteinG}g`;
      this.log('info', `已接收快捷指令记餐（用户 ${user.userId}，${log.mealType}，${log.calories} kcal，来源 ${log.source}）`, {
        source: 'health_planner',
        userId: user.userId
      });
      return {
        status: 200,
        body: {
          ok: true,
          day: updatedPlan.plan.day,
          id: log.id,
          mealType: log.mealType,
          mealLabel,
          source: log.source,
          sourceLabel,
          summary: log.summary,
          calories: log.calories,
          proteinG: log.proteinG,
          carbsG: log.carbsG,
          fatG: log.fatG,
          remainingCalories: rem.calories,
          remainingProteinG: rem.proteinG,
          notificationText,
          appleSyncItem
        }
      };
    } catch (error) {
      return { status: 400, body: { error: error?.message || '记餐估算失败，请稍后重试' } };
    }
  }

  async requestWatchReport(userId) {
    if (!this.enabled()) return 'unavailable';
    const uid = String(userId);
    if (this.manualWatchReports.has(uid)) return 'busy';
    this.manualWatchReports.add(uid);
    try {
      const user = this.plannerStore.getUser(userId);
      const canDeliver = () => this.enabled() && this.plannerStore.getUser(userId) === user;
      if (!await this.canReachMember(userId, user?.groupId) || !canDeliver()) return 'unavailable';
      if (!user) return 'missing';
      const data = this.plannerStore.watchDays.get(userId, 'yesterday', this.now());
      if (!data) return 'missing';
      return await this.sendWatchReport(user, data, canDeliver);
    } finally {
      this.manualWatchReports.delete(uid);
    }
  }

  watchReportDue(user, day, slot) {
    const now = beijingDateParts(this.now());
    return this.enabled() && this.plannerStore.getUser(user.userId) === user
      && user.push?.watchReport === true && this.settings.pushSlots.watchReport === slot
      && (privateAllowed(this.configStore.config, user.userId) || groupAllowed(this.configStore.config, user.groupId))
      && now.day === day && now.time >= slot;
  }

  async sendWatchReport(user, data, canDeliver, scheduledRetry = null) {
    const previousDate = priorDay(data.date);
    const previous = this.plannerStore.watchDays.get(user.userId, previousDate);
    const report = buildWatchDailyReport(data, previous);
    // Reuse generated advice for a known delivery failure of the same upload.
    let advice = scheduledRetry?.advice;
    if (!advice) {
      try {
        if (this.askModel && modelConfig(this.configStore.config, 'chat').deepseekKey) {
          advice = normalizeWatchAdvice(await this.askModel(buildWatchAdvicePrompt(report)));
        }
      } catch { /* Local advice also works when the model is offline. */ }
      if (scheduledRetry) scheduledRetry.advice = advice;
    }
    const adviceSource = advice?.length ? 'model' : 'local';
    if (adviceSource === 'local') advice = fallbackWatchAdvice(report);
    if (!canDeliver()) return 'unavailable';
    const image = await this.renderCard(() => buildWatchReportCardHtml({ report, advice, adviceSource }));
    const { metrics } = report.summary;
    const observations = [
      report.sleepRange && `主要睡眠 ${Math.round(report.sleepRange.totalAsleepMin)} 分钟`,
      metrics.stepCount && `${Math.round(metrics.stepCount.sum)} 步`,
      metrics.restingHeartRate && `静息心率 ${Math.round(metrics.restingHeartRate.avg)} 次/分`,
      metrics.oxygenSaturation && `血氧最低点测值 ${metrics.oxygenSaturation.min}%`
    ].filter(Boolean);
    const text = [`Apple Watch 健康日报 · ${data.date}`,
      ...observations,
      adviceSource === 'model' ? '今日建议' : '参考建议（本地生成）',
      ...advice.map(item => `${item.title}：${item.text}`)
    ].join('\n');
    // Account access, subscription and schedule can change during model generation or rendering.
    if (!canDeliver() || !await this.canReachMember(user.userId, user.groupId) || !canDeliver()) return 'unavailable';
    if (scheduledRetry && !this.plannerStore.claimPushSlot(user.userId, data.date, 'watchReport')) return 'unavailable';
    try {
      const segment = image ? { type: 'image', data: { file: 'base64://' + image.toString('base64') } }
        : { type: 'text', data: { text } };
      const send = part => this.onebot('send_private_msg', { user_id: user.userId, message: [part] }, this.configStore.config, 120);
      try {
        await send(segment);
      } catch (error) {
        if (!image || onebotFailureInfo(error).kind !== 'media_transfer') throw error;
        if (!await this.canReachMember(user.userId, user.groupId) || !canDeliver()) return 'unavailable';
        await send({ type: 'text', data: { text } });
      }
      if (scheduledRetry) this.watchRetries.delete(user.userId);
      return 'sent';
    } catch (error) {
      if (!scheduledRetry) throw error;
      const { kind } = onebotFailureInfo(error);
      // Keep the claim when QQ might already have delivered the message.
      if (['unreachable', 'auth', 'rejected', 'media_transfer'].includes(kind)) {
        this.plannerStore.releasePushSlot(user.userId, data.date, 'watchReport');
      }
      this.log('warn', `Watch 日报私聊未确认（${kind}，第 ${scheduledRetry.attempt} 次）`, { source: 'health_planner' });
    }
  }

  async tickWatchReports(day, time, slot) {
    if (!slot || time < slot) return;
    const scheduledAt = Date.parse(`${day}T${slot}:00+08:00`);
    let started = 0;
    for (const [id, state] of this.watchRetries) {
      if (state.day !== day || !this.plannerStore.getUser(id)?.push?.watchReport) this.watchRetries.delete(id);
    }
    for (const user of Object.values(this.plannerStore.state.users)) {
      if (started >= 3 || !this.enabled()) break;
      if (!this.watchReportDue(user, day, slot)) continue;
      const claimedToday = Object.entries(user.pushedSlots || {}).some(([key, at]) =>
        key.endsWith('|watchReport') && beijingDateParts(at).day === day);
      if (claimedToday) continue;
      const retry = this.watchRetries.get(user.userId);
      if (retry && retry.after > this.now()) continue;
      try {
        const data = this.plannerStore.watchDays.get(user.userId, 'yesterday', scheduledAt);
        if (!data || Object.hasOwn(user.pushedSlots || {}, `${data.date}|watchReport`)) {
          this.watchRetries.set(user.userId, { day, attempt: 0, after: this.now() + 5 * 60_000 });
          continue;
        }
        started++;
        const attempt = (retry?.attempt || 0) + 1;
        const delayMinutes = Math.min(120, 15 * 2 ** (attempt - 1));
        const next = { day, attempt, after: this.now() + delayMinutes * 60_000, collectedAt: data.collectedAt,
          advice: retry?.collectedAt === data.collectedAt ? retry.advice : null };
        this.watchRetries.set(user.userId, next);
        const canDeliver = () => this.watchReportDue(user, day, slot);
        if (await this.canReachMember(user.userId, user.groupId) && canDeliver()) {
          await this.sendWatchReport(user, data, canDeliver, next);
        }
      } catch {
        this.log('warn', '未能处理用户的 Watch 日报', { source: 'health_planner' });
      }
    }
  }

  resolveDueSlotsForUser(user, nowMin, pushSlots) {
    const mode = user.push?.mode || 'all';
    const slotsToSend = [];
    const morningSlot = pushSlots.morningOverview;
    const breakfastSlot = pushSlots.breakfast;
    const lunchSlot = pushSlots.lunch;
    const dinnerSlot = pushSlots.dinner;

    const isDue = hhmm => {
      const m = parseMinutes(hhmm);
      return m >= 0 && ((nowMin - m + 1440) % 1440) < 15;
    };
    const resolveSlot = (slotKey, singleMealType, hhmm) => {
      const m = parseMinutes(hhmm);
      return { slotKey, singleMealType, wrappedMidnight: m >= 0 && nowMin < m };
    };

    if (mode === 'morning') {
      const targetTime = morningSlot || breakfastSlot;
      if (isDue(targetTime)) slotsToSend.push(resolveSlot('morningOverview', '', targetTime));
      return slotsToSend;
    }

    if (mode === 'meals') {
      const bTime = breakfastSlot || morningSlot;
      if (isDue(bTime)) slotsToSend.push(resolveSlot('breakfast', 'breakfast', bTime));
      if (isDue(lunchSlot)) slotsToSend.push(resolveSlot('lunch', 'lunch', lunchSlot));
      if (isDue(dinnerSlot)) slotsToSend.push(resolveSlot('dinner', 'dinner', dinnerSlot));
      return slotsToSend;
    }

    // Default 'all': morning overview + lunch/dinner dynamic meal reminders
    if (isDue(morningSlot)) slotsToSend.push(resolveSlot('morningOverview', '', morningSlot));
    else if (!morningSlot && isDue(breakfastSlot)) slotsToSend.push(resolveSlot('breakfast', 'breakfast', breakfastSlot));
    if (isDue(lunchSlot)) slotsToSend.push(resolveSlot('lunch', 'lunch', lunchSlot));
    if (isDue(dinnerSlot)) slotsToSend.push(resolveSlot('dinner', 'dinner', dinnerSlot));
    return slotsToSend;
  }

  async sendScheduledPush(user, { slotKey, singleMealType }, day) {
    const payload = await this.buildPlanPayload(user.userId, {
      day,
      singleMealType,
      includeAiTip: !singleMealType // Save tokens by running optional AI tip on morning overview
    });
    if (!payload) return;

    const useGroup = user.push?.channel === 'group'
      && user.push?.targetGroupId
      && groupAllowed(this.configStore.config, user.push.targetGroupId);

    const action = useGroup ? 'send_group_msg' : 'send_private_msg';
    const target = useGroup ? { group_id: user.push.targetGroupId } : { user_id: user.userId };
    const mention = useGroup ? [{ type: 'at', data: { qq: String(user.userId) } }, { type: 'text', data: { text: '\n' } }] : [];

    if (payload.imageBuffer) {
      const headline = singleMealType
        ? `⏰ 到${MEAL_LABELS[singleMealType]}时间了，为你送上本餐食物份量建议${payload.plan.meals[singleMealType]?.adjustedFromLogs ? '（已按今日已吃动态微调）' : ''}：`
        : `☀️ 早安！为你整理了今天（${day}）的早 / 中 / 晚饮食克重方案：`;
      await this.onebot(action, {
        ...target,
        message: [
          ...mention,
          { type: 'text', data: { text: `${headline}\n` } },
          { type: 'image', data: { file: `base64://${payload.imageBuffer.toString('base64')}` } }
        ]
      }, this.configStore.config, 120);
      return;
    }

    await this.onebot(action, {
      ...target,
      message: [...mention, { type: 'text', data: { text: payload.text } }]
    }, this.configStore.config, 45);
  }

  async tick() {
    if (!this.enabled()) return;
    const { day, time } = beijingDateParts(this.now());
    this.watchJob ||= this.tickWatchReports(day, time, this.settings.pushSlots.watchReport)
      .finally(() => { this.watchJob = null; });
    await Promise.all([this.tickMeals(), this.watchJob]);
  }

  get scheduled() {
    return this.mealsRunning || this.watchJob !== null;
  }

  async tickMeals() {
    if (this.mealsRunning) return;
    this.mealsRunning = true;
    try {
      const nowMs = this.now();
      const { day, time } = beijingDateParts(nowMs);
      const nowMin = parseMinutes(time);
      const pushSlots = this.settings.pushSlots || {};

      for (const user of Object.values(this.plannerStore.state.users)) {
        if (!this.enabled()) break;
        if (!user.profile || user.push?.enabled === false) continue;
        const due = this.resolveDueSlotsForUser(user, nowMin, pushSlots);
        if (!due.length) continue;

        const targetGroup = user.push?.channel === 'group' && user.push?.targetGroupId ? user.push.targetGroupId : user.groupId;
        if (!await this.canReachMember(user.userId, targetGroup)) continue;

        const prevDay = beijingDateParts(nowMs - 86_400_000).day;
        for (const item of due) {
          if (!this.enabled()) break;
          const claimDay = item.wrappedMidnight ? prevDay : day;
          if (!this.plannerStore.claimPushSlot(user.userId, claimDay, item.slotKey)) continue;
          try {
            await this.sendScheduledPush(user, item, claimDay);
            this.log('info', `已推送饮食规划（用户 ${user.userId}，时段 ${item.slotKey}）`, {
              source: 'health_planner',
              userId: user.userId,
              slot: item.slotKey
            });
          } catch (error) {
            this.log('warn', `定时饮食推送失败（用户 ${user.userId}）：${error.message}`, {
              source: 'health_planner',
              userId: user.userId,
              slot: item.slotKey
            });
          }
        }
      }
    } finally {
      this.mealsRunning = false;
    }
  }

  start(withAccountTask = task => task()) {
    if (this.timer || this.closed) return;
    const step = async () => {
      if (this.closed) return;
      this.timer = setTimeout(step, 60000);
      this.timer.unref();
      try { await withAccountTask(() => this.tick()); } catch { this.log('warn', '定时健康推送检查未完成'); }
    };
    this.timer = setTimeout(step, 1500);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    this.watchRetries.clear();
    this.manualWatchReports.clear();
    clearTimeout(this.timer);
    this.timer = null;
    this.helpImage?.cancel?.();
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}
