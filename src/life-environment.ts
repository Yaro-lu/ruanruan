import { readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const HOUR = 3600000;
export const LIFE_NEWS_FEED = 'https://www.chinanews.com.cn/rss/scroll-news.xml';
export interface LifeNews { id: string; title: string; url: string; publishedAt: number; source: string }
const clean = (text: string) => text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, '')
  .replace(/&(?:amp|lt|gt|quot|apos);/g, x => ({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"}[x]!)).trim();

export function parseLifeNews(xml: string, now: number): LifeNews[] {
  if (xml.length > 262144) throw Error('Life news feed too large');
  const result: LifeNews[] = [];
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const field = (name: string) => clean(match[1].match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'))?.[1] ?? '');
    const title = field('title'), publishedAt = Date.parse(field('pubDate'));
    let url: URL;
    try { url = new URL(field('link')); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || !/(^|\.)chinanews\.com(?:\.cn)?$/i.test(url.hostname) || !title || title.length > 200
      || !Number.isFinite(publishedAt) || publishedAt > now + 5 * 60000 || now - publishedAt > 36 * HOUR) continue;
    const id = 'news:' + createHash('sha256').update(url.href).digest('hex').slice(0, 16);
    if (!result.some(row => row.id === id)) result.push({ id, title, url: url.href, publishedAt, source: '中国新闻网 RSS 标题' });
    if (result.length === 40) break;
  }
  return result;
}

export function lifeCalendar(now: number) {
  const day = new Date(now + 8 * HOUR).toISOString().slice(0, 10);
  const lunarParts = (at: number) => new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
    timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', year: 'numeric',
  }).formatToParts(at);
  const parts = lunarParts(now), month = parts.find(x => x.type === 'month')?.value;
  const lunarDay = Number(parts.find(x => x.type === 'day')?.value);
  const festivals: string[] = [];
  const solar: Record<string, string> = {'01-01':'元旦','05-01':'劳动节','10-01':'国庆节','05-16':'阮阮的生日'};
  if (solar[day.slice(5)]) festivals.push(solar[day.slice(5)]);
  if (month === '正月' && lunarDay === 1) festivals.push('春节');
  if (month === '正月' && lunarDay === 15) festivals.push('元宵节');
  if (month === '五月' && lunarDay === 5) festivals.push('端午节');
  if (month === '八月' && lunarDay === 15) festivals.push('中秋节');
  const tomorrow = lunarParts(now + 24 * HOUR);
  if (tomorrow.some(x => x.type === 'month' && x.value === '正月') && tomorrow.some(x => x.type === 'day' && x.value === '1')) festivals.push('除夕');
  return { day, weekday: new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai',weekday:'long'}).format(now),
    lunar: parts.map(x => x.value).join(''), festivals, basis: '日历提示；不代表法定放假或店铺停业，工作仍以已保存班表为准' };
}

export function readLifeEnvironment(directory: string, now: number) {
  let headlines: LifeNews[] = [];
  let fetchedAt: number | undefined;
  try {
    const path = join(directory, 'news-cache.json');
    if (statSync(path).size <= 65536) {
      const cache = JSON.parse(readFileSync(path, 'utf8'));
      if (Number.isFinite(cache.fetchedAt) && cache.fetchedAt <= now && now - cache.fetchedAt <= 6 * HOUR && Array.isArray(cache.items)) {
        fetchedAt = cache.fetchedAt;
        headlines = cache.items.filter((x: LifeNews) => x && typeof x.id === 'string' && x.id.startsWith('news:')
          && typeof x.title === 'string' && x.title.length <= 200 && typeof x.url === 'string'
          && /^https?:\/\/(?:[\w-]+\.)*chinanews\.com(?:\.cn)?\//.test(x.url)
          && Number.isFinite(x.publishedAt) && x.publishedAt <= now && now - x.publishedAt <= 36 * HOUR).slice(0, 40);
        // Rotate a few real headlines; no extra model or web call per scene.
        const offset = Math.floor(now / (3 * HOUR)) % Math.max(1, headlines.length);
        headlines = [...headlines.slice(offset), ...headlines.slice(0, offset)].slice(0, 3);
      }
    }
  } catch { /* Missing or invalid public cache means no current news. */ }
  return { calendar: lifeCalendar(now), news: {status: headlines.length ? 'available' : 'unknown', fetchedAt,
    headlines, basis: '仅有媒体标题及来源，正文和人物内幕未知；供可选谈资，不是亲历事件'} };
}

export function createLifeNewsPoller(directory: string, request: typeof fetch = fetch) {
  let nextAt = 0;
  try { nextAt = Number(JSON.parse(readFileSync(join(directory,'news-cache.json'),'utf8')).fetchedAt) + 3 * HOUR; } catch {}
  return { async refresh(signal?: AbortSignal, now = Date.now()) {
    if (now < nextAt) return;
    nextAt = now + 30 * 60000;
    const timeout = AbortSignal.timeout(6000);
    const response = await request(LIFE_NEWS_FEED, { redirect:'error', signal:signal ? AbortSignal.any([signal,timeout]) : timeout });
    if (!response.ok || !response.body) throw Error('Life news feed unavailable');
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const {value,done} = await reader.read(); if(done)break;
        size += value.length;
        if(size > 262144)throw Error('Life news feed too large');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const items = parseLifeNews(Buffer.concat(chunks).toString('utf8'), now);
    const path = join(directory,'news-cache.json'), temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp,JSON.stringify({fetchedAt:now,source:LIFE_NEWS_FEED,items}),{mode:0o600});renameSync(temp,path);
    nextAt = now + 3 * HOUR;
  } };
}
