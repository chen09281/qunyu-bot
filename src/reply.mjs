// 剥离代码块外层围栏标记，完整保留代码正文。
function unwrapCodeFence(block) {
  return block
    .replace(/^(?:```|~~~)[^\n]*\r?\n?/, '')
    .replace(/\r?\n?(?:```|~~~)\s*$/, '');
}

/**
 * 去除模型回复中残留的 Markdown 排版符号，转换为适合 QQ 纯文本阅读的表达；
 * 保留网址、数学乘号、脱敏星号（4 个及以上连续 *）及标识符下划线。
 */
export function stripMarkdownForQQ(text) {
  if (!text) return '';
  const preserved = [];
  const stash = value => {
    const token = `\u0000KEEP_${preserved.length}\u0000`;
    preserved.push(value);
    return token;
  };
  let output = text
    // 保护网址与脱敏星号（如 138****1234）不被当作 Markdown 处理
    .replace(/https?:\/\/[^\s)）\]】>》"'`]+/gi, stash)
    .replace(/\*{4,}/g, stash)
    // Markdown 链接转为普通文字或「文字（链接）」
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\u0000KEEP_\d+\u0000)\)/g, (_, label, target) => {
      const cleanLabel = label.trim();
      return !cleanLabel || cleanLabel === target ? target : `${cleanLabel}（${target}）`;
    })
    // 清除独立分隔线、行首标题井号与引用符号
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}(?:\r?\n|$)/gm, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
    // 无序列表前缀转为轻量圆点项目符
    .replace(/^([ \t]*)[-*+][ \t]+/gm, '$1· ')
    // 行内代码反引号
    .replace(/`([^`\n]+)`/g, '$1')
    // 三星号与双星号强调（同步吸收闭合星号前的多余空格）
    .replace(/\*\*\*[ \t]*((?:(?!\*\*\*|\n).)+?)[ \t]*\*\*\*/g, '$1')
    .replace(/\*\*[ \t]*((?:(?!\*\*|\n).)+?)[ \t]*\*\*/g, '$1')
    // 成对单星号斜体（前后均为非空白字符，不误伤 3 * 4 乘号）
    .replace(/(?<![\w*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![\w*])/g, '$1')
    // 兜底清除未闭合的孤立 ** / ***
    .replace(/(?<!\*)\*{2,3}(?!\*)/g, '')
    // 双下划线强调与删除线（不误伤 foo_bar_baz 变量名）
    .replace(/(?<![\w_])__([^\s_](?:[^_\n]*?[^\s_])?)__(?![\w_])/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1');
  output = output.replace(/\u0000KEEP_(\d+)\u0000/g, (_, idx) => preserved[Number(idx)] ?? '');
  return output;
}

// Keep useful answer text, but omit the citation appendix commonly added after web search,
// and strip Markdown formatting that QQ text messages cannot render.
export function cleanGroupReply(text) {
  return String(text ?? '').split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g).map((part, index) => {
    if (index % 2) return unwrapCodeFence(part);
    let sources = false;
    const withoutSources = part.split('\n').filter(line => {
      const plain = line.replace(/^\s*(?:#{1,6}\s*|[-*]\s+)?/, '').replace(/\*\*/g, '').trim();
      if (/^(?:参考(?:资料|来源|链接|文献)|(?:信息|数据|资料)?来源|引用来源|sources?|references?)\s*[:：]?\s*$/i.test(plain)) { sources = true; return false; }
      if (sources && /^\s*#{1,6}\s+/.test(line)) sources = false;
      if (sources) return false;
      if (/^(?:参考(?:资料|来源|链接|文献)|(?:信息|数据|资料)?来源|引用来源|sources?|references?)\s*[:：]/i.test(plain)) return false;
      return !/^\s*\[\^?\d+\]:\s*/.test(line);
    }).join('\n')
      .replace(/\[(?:\^?\d+|来源|参考(?:资料|来源|链接)?|source)\]\(https?:\/\/[^\s)]+\)/gi, '')
      .replace(/\[\^?\d+(?:\s*[,，、–-]\s*\d+)*\]|【\d+(?:\s*[,，、–-]\s*\d+)*】/g, '')
      .replace(/cite[^]*/g, '')
      .replace(/[（(](?:来源|参考|source)\s*[:：][^\n）)]*[）)]/gi, '');
    return stripMarkdownForQQ(withoutSources).replace(/[ \t]+\n/g, '\n');
  }).join('').replace(/\n{3,}/g, '\n\n').trim();
}
