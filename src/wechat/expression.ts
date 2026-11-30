// Interpret known WeChat labels as possible tone, never as proof of intent.
const HINTS: Record<string,string> = {
  旺柴:'可能是调侃、反话、试探或会意；结合整段对话，不据此认定冒犯或保证善意',
  裂开:'可能是崩溃、震惊或夸张吐槽', 捂脸:'可能是尴尬、自嘲或无奈',
  笑哭:'觉得好笑，也可能是无奈地笑', 破涕为笑:'觉得好笑，也可能是无奈地笑',
  微笑:'可能是礼貌、克制或讽刺，取决于语境', 偷笑:'可能在偷着乐或开玩笑',
  调皮:'玩笑、逗弄的可能线索', 害羞:'可能害羞或不好意思',
  白眼:'可能嫌弃、无语或熟人互损', 无语:'可能无语、尴尬或不想展开',
  嘿哈:'可能得意、玩笑或起哄', 吃瓜:'可能在围观、好奇或看热闹',
  狗头:'可能是调侃或反话', 机智:'可能得意或会意', 可怜:'可能委屈、示弱或撒娇',
  皱眉:'可能困惑、担心或不满', 叹气:'可能疲惫、失望或无奈',
  流泪:'可能难过、感动或夸张表达', 大哭:'可能强烈难过或夸张吐槽',
  发怒:'可能生气或夸张抗议', 呲牙:'可能开心或打趣', 强:'可能赞同或夸赞',
  抱拳:'可能感谢、佩服或告辞', 握手:'可能认可、合作或客气回应',
  爱心:'可能喜欢、感谢或亲近', 心碎:'可能失落、伤心或玩笑式受伤',
};
export function expressionHints(text: string) {
  return [...new Set([...text.matchAll(/\[([^\]\n]{1,12})\]/gu)].map(m=>m[1]))]
    .filter(name=>HINTS[name]).map(name=>({name,possibleMeaning:HINTS[name]}));
}

const NATIVE_LABELS = new Set([...Object.keys(HINTS), ...(`
  撇嘴 色 发呆 得意 闭嘴 睡 尴尬 惊讶 难过 酷 冷汗 抓狂 吐 愉快 傲慢 饥饿 困 惊恐 流汗 憨笑
  悠闲 奋斗 咒骂 疑问 嘘 晕 疯了 衰 骷髅 敲打 再见 擦汗 抠鼻 鼓掌 糗大了 坏笑 左哼哼 右哼哼
  哈欠 鄙视 委屈 快哭了 阴险 亲亲 吓 恐惧 可爱 笑脸 奸笑 苦涩 翻白眼 熬夜 吃惊 比心 捂嘴 合十
  耶 福 旺 拜年 加油 一起加油 让我看看 社会社会 哇 打脸 戴墨镜 睡着了 石化 成功 胜利 弱 OK 举手 挥手
  庆祝 烟花 爆竹 玫瑰 凋谢 嘴唇 飞吻 拥抱 蛋糕 咖啡 饭 西瓜 炸弹 便便 月亮 太阳 礼物 跳跳 发抖
  怄火 转圈 磕头 回头 跳绳 投降 激动 乱舞 献吻 左太极 右太极 NO 爱你 差劲 勾引 拳头 骰子
`.trim().split(/\s+/u))]);
const nativeToken = /(?<!\[)\[([^\[\]\r\n]{1,12})\](?![\](])/gu;

function nativeLabels(text: string) {
  return new Set([...text.matchAll(nativeToken)].map(match => match[1]).filter(label => NATIVE_LABELS.has(label)));
}

export function stripWechatExpressions(text: string, labels: ReadonlySet<string>) {
  return text.replace(nativeToken, (token, label: string) => labels.has(label) ? '' : token);
}

/** History and candidates are ordered from oldest to newest, one entry per bubble. */
export function limitWechatExpressions(messages: string[], history: string[]) {
  const recent = history.slice(-4).map(nativeLabels);
  const removed = new Set<string>();
  const texts = messages.flatMap(text => {
    const labels = nativeLabels(text);
    const [penultimate, latest] = recent.slice(-2);
    const blocked = recent.length === 4 && recent.every(previous => previous.size > 0)
      ? labels : new Set([...labels].filter(label => penultimate?.has(label) && latest?.has(label)));
    const visible = blocked.size ? stripWechatExpressions(text, blocked).trim() : text;
    for (const label of blocked) removed.add(label);
    if (!visible) return [];
    recent.push(blocked.size ? nativeLabels(visible) : labels);
    if (recent.length > 4) recent.shift();
    return [visible];
  });
  return { texts, removed };
}

export function hasWechatExpression(text: string) {
  return nativeLabels(text).size > 0;
}

/** Outbound character text only. WeChat [labels], asset IDs, ordinary numbers
 * and text copyright/trademark signs remain valid; names/evidence stay intact. */
export function hasUnicodeEmoji(text: string) {
  const visible = text.replace(/[©®™](?!\uFE0F)/gu, '');
  return /\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[0-9#*]\uFE0F?\u20E3/u.test(visible);
}
