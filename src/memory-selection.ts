import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryDocument } from './semantic-memory.js';
import type { MemoryEvent } from './memory-events.js';
import type { FactSource, StoredMemoryFact } from './memory-fact-store.js';

// The transport record, never its rendered speaker prefix, determines whether
// there is anything to recall. Media lookup still uses the original journal.
export function placeholder(text: string): boolean {
  const body = text.trim();
  return !body || /^(?:\[(?:图片|视频|表情包|动画表情|语音|文件|已按要求遗忘)\]\s*)+$/u.test(body)
    || /^当前微信版本不支持展示该内容[，,]?(?:请升级至最新版本。?)?$/u.test(body);
}

const day = 86400000, offset = 8 * 3600000;
function nextDay(t: number, shift = 0) {
  return (Math.floor((t + offset) / day) + shift + 1) * day - offset;
}
// Only infer an end for a single, unambiguous local day. An expired proposal
// remains historically searchable and is never marked completed or cancelled.
export function dayEnd(quote: string, at: string): number | undefined {
  if (/每|以后|之后|之前|开始|一直|连续|改到|周|星期|[年月号]|到|至|几天|下个|起(?:码|算|就|，|。|$)/u.test(quote)) return;
  const days = [...quote.matchAll(/今天|今晚|今早|今夜|明天|明早|明晚|后天/gu)];
  if (days.length !== 1) return;
  return nextDay(Date.parse(at), days[0][0].startsWith('今') ? 0 : days[0][0].startsWith('明') ? 1 : 2);
}
// Seven elapsed days is a recall budget, never a new occurrence date.
// Keep durable goals, recurring intentions and explicit schedules separate.
export function planEnd(quote:string,at:string,stable=false,from?:string,label='') {
  const start=Date.parse(at);
  if(stable || !Number.isFinite(start) || /长期|一直|坚持|梦想|理想|将来|以后|有朝一日|总有一天|迟早|终身|攒钱|希望有一天|每|定期|反复|经常|习惯|持续/u.test(quote+' '+label))return;
  const end=dayEnd(quote,at);
  if(end!==undefined)return end;
  if(/下(?:个)?(?:周|星期)/u.test(quote)&&!/下下|之后|开始|持续|到|起|之前|[年月号]/u.test(quote)){
    const weekday=(new Date(start+offset).getUTCDay()+6)%7;
    return nextDay(start,13-weekday);
  }
  if(from&&Date.parse(from)>start+7*day)return;
  if(/周|星期|礼拜|年|月|季度|假期|节后|节前|月底|明[早天晚]|后天|下个版本|[一二三四五六七八九十百\d]+\s*(?:号|日|天后)|\d+[-/]\d+|未来|目标|愿望/u.test(quote+' '+label))return;
  return start+7*day;
}
export function expiredEvent(event: MemoryEvent, now = Date.now()) {
  if (event.state !== 'planned') return false;
  const last = event.sources.at(-1);
  const end = event.scheduledAt ? nextDay(Date.parse(event.scheduledAt))
    : last && planEnd(last.quote,last.at,false,undefined,event.title);
  return end !== undefined && end <= now;
}
export function currentFact(f: StoredMemoryFact, now = Date.now()) {
  if (f.assertion === 'plan') {
    const end = f.validTo ? Date.parse(f.validTo) : planEnd(f.source.quote,f.source.at,f.stable,f.validFrom,f.attribute);
    if (end !== undefined && end <= now && Date.parse(f.validFrom) <= now) return false;
  }
  // Unconfirmed group reports are available as such through source history,
  // never as constraints or an assertion by the person being discussed.
  return !(f.scope.kind === 'group' && (f.subjectId.startsWith('local_')
    || f.assertion === 'reported' || f.assertion === 'uncertain'
    || f.sources.some(s => !s.speakerId || s.speakerId !== f.subjectId)));
}
type NoteRef = { id: string; source?: { messageId: string; at: string }; updatedAt: string };
export function correctionMask(directory: string, account: string, notes: NoteRef[], retired: Iterable<string>, now = Date.now()) {
  const blocked = new Set(retired);
  const invalid = new Map<string, number>();
  let records: unknown;
  try {
    records = JSON.parse(readFileSync(join(directory, 'providers', 'appearance-corrections.json'), 'utf8')).records;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    records = [];
  }
  if (!Array.isArray(records)) throw Error('Invalid appearance corrections');
  for (const row of records) {
    if (row.accountId !== account && row.accountId !== 'character:ruanruan') continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || !Array.isArray(row.invalidates)) throw Error('Invalid appearance correction');
    if (at > now) continue;
    for (const target of row.invalidates) {
      if (!target.dimensions.some((dim: string) => dim === 'color' || dim === 'style')) continue;
      const key = target.sourceId;
      invalid.set(key, Math.max(invalid.get(key) ?? 0, at));
      if (key.startsWith('chat:')) blocked.add(key.slice(5));
    }
  }
  // Some notes cite a different message from the separately retracted speech
  // (e.g. a delivered photo). Suppress both representations in free text.
  for (const n of notes) if (n.source && (invalid.get('note:' + n.id) ?? -1) >= Date.parse(n.source.at))
    blocked.add(n.source.messageId);
  const message = (m: { id: string; payload?: unknown; replyTo?: { sourceId?: string } }) => {
    const payload = m.payload as any;
    const quote = m.replyTo ?? payload?.replyTo ?? payload?.chatContext?.replyTo;
    return !blocked.has(m.id) && !(quote?.sourceId && blocked.has(quote.sourceId));
  };
  const note = (n: NoteRef) => !(n.source && blocked.has(n.source.messageId))
    && !((invalid.get('note:' + n.id) ?? -1) >= Date.parse(n.source?.at ?? n.updatedAt));
  const document = (d: MemoryDocument) => !((invalid.get(d.id) ?? -1) >= d.at);
  return { blocked, message, note, document };
}

// One message can contain several unrelated facts. Only collapse a plan
// against an event when the person, source and exact evidence all agree.
export function sameEvidence(a: FactSource, b: FactSource) {
  return !!a.speakerId && a.speakerId === b.speakerId && a.messageId === b.messageId
    && a.quote.trim() === b.quote.trim() && Date.parse(a.at) === Date.parse(b.at);
}
export function redundantPlan(f: StoredMemoryFact, events: MemoryEvent[]) {
  return f.assertion === 'plan' && events.some(e => e.scope.kind === f.scope.kind && e.scope.id === f.scope.id
    && f.sources.every(s => e.sources.some(t => sameEvidence(s, t))));
}

export interface Presented { ids: Set<string>; sources: Set<string> }
export function presented(facts: StoredMemoryFact[], events: Pick<MemoryEvent,'id'|'sources'>[], notes: NoteRef[]): Presented {
  return { ids: new Set([...facts.map(x => 'fact:' + x.id), ...events.map(x => 'event:' + x.id), ...notes.map(x => 'note:' + x.id)]),
    sources: new Set([...facts, ...events].flatMap(x => x.sources.map(s => s.messageId)).concat(notes.flatMap(x => x.source ? [x.source.messageId] : []))) };
}
// Collapse redundant projections before the hit limit so the next independent
// candidate can fill the space. Do not collapse two independent atomic facts.
export function selectHits(ranked: MemoryDocument[], shown?: Presented) {
  const covered = new Set(shown?.sources);
  const choices = ranked.filter(d => !shown?.ids.has(d.id));
  for (const d of choices) if (d.kind === 'event' || d.kind === 'fact')
    for (const id of d.sourceIds) covered.add(id);
  return choices.filter(d => {
    if (!d.sourceIds.length || d.kind === 'fact' || d.kind === 'event') return true;
    if (d.sourceIds.every(id => covered.has(id))) return false;
    for (const id of d.sourceIds) covered.add(id);
    return true;
  }).slice(0, 5);
}
