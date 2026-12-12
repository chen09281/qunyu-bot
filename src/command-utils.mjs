import { extractCommandText } from './images.mjs';
import { HelpImage } from './help-image.mjs';

export const isValidQq = value => /^\d{5,20}$/.test(String(value ?? ''));

export function pruneTimestampMap(map, now = Date.now(), ttlMs = 600000) {
  if (!map || typeof map.entries !== 'function') return;
  for (const [k, at] of map.entries()) {
    if (now - at > ttlMs) map.delete(k);
  }
}

export const botHelpImageSize = { width: 1080, height: 3160 };

export class BotHelpImage extends HelpImage {
  constructor(options = {}) {
    super({
      ...options,
      ...botHelpImageSize,
      page: new URL('./help-overview.html', import.meta.url),
      label: '全局指令帮助图片'
    });
  }
}

export function parseGlobalHelpCommand(event) {
  const extracted = extractCommandText(event?.message, event?.self_id, {
    allowMedia: false,
    allowAtOther: false
  });
  if (!extracted || !extracted.text) return null;
  const match = /^[/#](?:帮助|指令|菜单|功能|help)(?:\s+([\s\S]*))?$/i.exec(extracted.text);
  if (!match) return null;
  const arg = String(match[1] || '').trim();
  if (arg) return null;
  return { type: 'global_help' };
}

export function globalHelpText() {
  return [
    '🏝️ 群屿 QQ 机器人 · 全局指令导航：',
    '【AI 对话、文件与网页速读】',
    '· 群聊 @机器人 提问/附图/语音/合并转发/文件(.docx/.xlsx/.pdf/.csv/.txt/.md/.json)（私聊白名单直接发消息）',
    '· @机器人 生成一份 Word / PDF / CSV / XLSX 文档或表格（自动导出群文件或私聊文件）',
    '· /读网页 <网址> · /总结网页 <网址> · /读仓库 <owner/repo>',
    '【记忆、知识库与定时提醒】',
    '· /记住 <内容> · /记忆 · /忘记 <序号或关键词> · /清空记忆',
    '· /知识库 帮助（添加|列表|搜索|删除|清空 群专属 FAQ）',
    '· /提醒 <时间> <内容> · /提醒 列表 · /提醒 取消 <序号>',
    '【角色酒馆与情绪羁绊】',
    '· /酒馆 帮助 · /酒馆 文档 · /酒馆 列表 · /酒馆 切换 <角色>',
    '· /情绪（雷达档案）· /投喂 <礼物> · /剧场 · /羁绊榜 · /ooc <指示>',
    '【每日签到与健康管家】',
    '· /签到 帮助 · /签到 文档 · /签到 开通 · /签到 · /签到 状态',
    '· /健康 帮助 · /健康 录入 ... · /吃什么 · /记一餐 · /健康 同步',
    '【订阅推送与游戏日历】',
    '· /订阅 帮助 · /订阅 文档 · /订阅 <博主主页> · /订阅 游戏 鸣潮|方舟|zzz|zmd',
    '· /兑换码 [游戏名] · /日历 [游戏名]',
    '【娱乐工坊、点歌与解说】',
    '· /玩法（完整娱乐帮助）· /今日运势 · /语录 · /存语录 · /群日报',
    '· /喜报 <文案> · /悲报 <文案> · /举牌 <文案> · /十连 <游戏> · .r 1d100',
    '· /海龟汤 开局 · /卧底 开局 · @点歌 <歌名> · /解说 帮助',
    '· /发起投票 标题|选项1|选项2 · /投票 <序号> · /结束投票 · /帮我选 A|B|C'
  ].join('\n');
}
