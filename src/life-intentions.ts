import {createHash} from 'node:crypto';
import { LIFE_ACTIONS, parseLifeProposal } from './life-actions.js';

export interface LifeIntention {id:string;text:string;at:number;notBefore:number;until:number;action?:string;
  revision?:number; sourceId?:string; sourceIds?:string[]; originScope?:string; subject?:string }
export interface LifeChoice {id:string;action:string|null;text:string;source:'chat'|'routine'|'thread';randomFactor:number;allowedActions?:string[];
  originScope?:string; originPlanId?:string; planRevision?:number; threadId?:string; threadTopic?:string; topicKey?:string; subject?:string;
  recentOutcome?:string; recentProgress?:string; }

export function lifeNextAction(next: string, fallback?: string) {
  if (/到家|回家|在(?:家|住处)|(?:家里|住处)(?:再|时|后)/u.test(next)) {
    if (fallback && LIFE_ACTIONS[fallback]?.place === 'home') return fallback;
    return /音乐|听歌|副歌/u.test(next) ? 'music' : 'home_moment';
  }
  if (/上班|到(?:店|门店|柜台)|(?:在|回|去)(?:店里|店内|门店)|(?:观察|看|留意|检查).{0,20}(?:顾客|客人|售出|柜台|货架|收银台)/u.test(next)) {
    return fallback && LIFE_ACTIONS[fallback]?.place === 'shop' ? fallback : 'shop_observation';
  }
  return fallback;
}

export const LIFE_THREAD_PAUSE_MS = 24 * 3_600_000;

export function intentionSubject(text: string) {
  return text.match(/西湖|湖滨公园|公园|湖边|杯子|衣服|零食|耳机/u)?.[0];
}
export function isSelfLifeIntention(text:string) {
  return !/微信|转账|密码|身份证|住址|医院|你|您|网友|朋友|同学|见面|约会|约饭|(?:去|到|在).{1,12}家|给(?!自己|家里).{1,20}(?:买|带|送|挑)|(?:和|跟|陪|带|约).{0,20}(?:他|她|去|来|吃|逛)/u.test(text);
}
export function intentionAction(text:string) {
  if(!isSelfLifeIntention(text))return;
  if(/西湖|公园|湖边|游玩|出去玩|出门玩/u.test(text))return 'excursion';
  if(/散步|走走|逛逛|出门逛/u.test(text))return 'walk';
  if(/买|购物|挑.{0,8}(?:杯|衣|东西)/u.test(text))return 'shopping';
  if(/吃|做饭|煮|烤肉/u.test(text))return 'meal';
  if(/听歌|音乐/u.test(text))return 'music';
  if(/休息|躺|窝着/u.test(text))return 'rest';
  if(/看看|研究|琢磨/u.test(text))return 'curiosity';
}
export function intentionWindow(text:string,at:number,until:number) {
  const date=new Date(at+8*3600000),midnight=Date.parse(`${date.toISOString().slice(0,10)}T00:00:00+08:00`);
  const day=midnight+(/明天/u.test(text)?86400000:0);
  const hour=/下午/u.test(text)?13:/晚上|今晚/u.test(text)?19:/中午/u.test(text)?12:/早上|上午/u.test(text)?8:undefined;
  return {notBefore:Math.max(at,hour===undefined?day:day+hour*3600000),until};
}
export function lifeChoices(seed:string,available:string[],plans:LifeIntention[],now:number):LifeChoice[] {
  const rows:Omit<LifeChoice,'randomFactor'>[]=[{id:'continue',action:null,text:'继续当前安排',source:'routine'},
    ...available.map(action=>({id:action,action,text:LIFE_ACTIONS[action].text,source:'routine' as const})),
    ...plans.filter(plan=>plan.notBefore<=now&&plan.until>now&&(!plan.action||available.includes(plan.action))).slice(0,1)
      .map(plan=>({id:plan.id,action:plan.action??null,allowedActions:plan.action?[plan.action]:available,
        text:plan.subject && plan.action ? LIFE_ACTIONS[plan.action].text + '，对象是' + plan.subject
          : plan.action ? LIFE_ACTIONS[plan.action].text : '继续原先想过的一件小事',
        originScope:plan.originScope, originPlanId:plan.id, planRevision:plan.revision, subject:plan.subject, source:'chat' as const}))];
  return rows.map(row=>({...row,randomFactor:randomWeight(seed,row.id)/100}));
}
function randomWeight(seed: string, id: string) {
  return 85 + createHash('sha256').update(seed + ':' + id).digest().readUInt32BE(0) % 31;
}

const sceneTopics: Record<string, readonly string[]> = {
  meal: ['手边的食材和今天想吃的口味', '简单热食，份量随今天的胃口', '昨晚剩下的东西有没有想换个吃法'],
  music: ['一段副歌有哪句想跟着哼', '找一段符合此刻心情的旋律', '留意一段没怎么听过的前奏'],
  home_moment: ['手边一件小物，用起来哪里顺手', '和小林碰巧都在厨房时的一点小事', '出门穿搭的一处小犹豫'],
  shop_observation: ['货架价签和包装', '客人拿起又放回的货品', '伸手才能够到的小物摆放'],
  shop_moment: ['理货时看见一处容易忽略的小细节', '柜台空当的一件顺手小事'],
  curiosity: ['日常见闻里还没想通的小问题', '一件小物为何这么设计'],
  walk: ['附近的风和路边小细节', '走平时不太走的一小段路'],
};
export function diverseLifeChoices(seed: string, available: string[], plans: LifeIntention[],
  threads: { id: string; topic: string; next: string; until: number; action?: string; topicKey?: string; originScope?: string; originPlanId?:string;
    resumeAfter?:number; lastProgress?:string }[],
  recent: { id?:string; at: number; topicKey?: string; summary?: string; originScope?: string; originPlanId?:string; completed?: boolean }[], now: number): LifeChoice[] {
  const options: Omit<LifeChoice,'randomFactor'>[] = [{ id:'continue', action:null, text:'继续当前安排', source:'routine' }];
  const plan = plans.find(p => p.action && available.includes(p.action) && p.notBefore <= now && p.until > now && p.originScope);
  if (plan) {
    const action = plan.action!;
    options.push({ id:plan.id, action, text:plan.subject ? `${LIFE_ACTIONS[action].text}，对象是${plan.subject}` : LIFE_ACTIONS[action].text,
      originScope:plan.originScope, originPlanId:plan.id, source:'chat', planRevision:plan.revision ?? 0, topicKey:plan.id, subject:plan.subject });
  }
  const isVisible = (t: typeof threads[number]) => !t.originScope || !plan || t.originScope === plan.originScope && t.originPlanId === plan.id;
  const thread = threads.map(t=>({ ...t, action:lifeNextAction(t.next,t.action) })).find(t => t.action && available.includes(t.action)
    && t.until > now && (t.resumeAfter ?? 0) <= now && isVisible(t));
  const referenceScope = plan?.originScope ?? thread?.originScope;
  const referencePlan = plan?.id ?? thread?.originPlanId;
  const visible = recent.filter(row => !row.originScope || row.originScope === referenceScope && row.originPlanId === referencePlan);
  if (thread) {
    const last = visible.find(row => row.topicKey === thread.topicKey);
    options.push({ id:`thread:${thread.id}`, action:thread.action!, source:'thread', threadId:thread.id, threadTopic:thread.topic, topicKey:thread.topicKey,
      text:`${thread.topic}，这回可以${thread.next}`, originScope:thread.originScope, originPlanId:thread.originPlanId,
      recentOutcome:last?.summary?.slice(0,100), recentProgress:thread.lastProgress });
  }
  const routine = available.filter(action => !options.some(choice => choice.action === action)).flatMap(action =>
    (sceneTopics[action] ?? [LIFE_ACTIONS[action].text]).map((text,index) => {
      const id = `${action}:${index}`;
      const last = visible.find(row => row.topicKey === id && row.completed !== false && now - row.at < 48 * 3_600_000);
      return { id, action, source:'routine' as const, topicKey:id, text: index === 0 && !sceneTopics[action] ? text : `${LIFE_ACTIONS[action].text}。关注${text}`,
        recentOutcome:last?.summary?.slice(0,100), repeated: !!last && !['meal','rest','shop_break'].includes(action) };
    })).filter(option=>!threads.some(t=>t.topicKey===option.topicKey && t.until>now && isVisible(t)));
  routine.sort((a,b) => Number(a.repeated) - Number(b.repeated) || randomWeight(seed,b.id) - randomWeight(seed,a.id));
  for (const option of routine) {
    if (options.length === 4) break;
    if (!options.some(choice => choice.action === option.action)) {
      const { repeated: _repeated, ...choice } = option;
      options.push(choice);
    }
  }
  return options.map(choice => ({ ...choice, randomFactor:randomWeight(seed,choice.id)/100 }));
}

function sameProgress(a: string, b?:string) {
  const normalize = (text:string) => text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}]/gu,'');
  if (!b) return false;
  const left=normalize(a), right=normalize(b);
  if (!left || !right) return false;
  if (left===right) return true;
  if (Math.min(left.length,right.length)<8) return false;
  if (left.includes(right) || right.includes(left)) return Math.abs(left.length-right.length)<=3;
  const pairs=(value:string)=>new Set(Array.from({length:value.length-1},(_,i)=>value.slice(i,i+2)));
  const x=pairs(left), y=pairs(right);
  return 2*[...x].filter(pair=>y.has(pair)).length/(x.size+y.size)>=0.82;
}

export function repeatsLifeOutcome(outcome:string, previous:string[]) {
  return previous.some(summary=>sameProgress(outcome,summary));
}

export function selectedLifeExperience(raw: string, choices: LifeChoice[], goalIds: string[], threadIds: string[]) {
  const value = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, ''));
  if (!Array.isArray(value?.choices) || value.choices.length !== choices.length) throw Error('心跳缺少候选评分');
  const scores: Record<string,number> = Object.create(null);
  const replies = new Map<string, typeof value.choices[number]>();
  for (const row of value.choices) {
    if (!row || replies.has(row.id) || !choices.some(choice => choice.id === row.id)
      || !Number.isInteger(row.score) || row.score < 0 || row.score > 100) throw Error('心跳候选评分错误');
    scores[row.id] = row.score;
    replies.set(row.id,row);
  }
  const weighted = (choice: LifeChoice) => scores[choice.id] * Math.round(choice.randomFactor * 100);
  const selected = [...choices].sort((a,b) => weighted(b) - weighted(a)
    || Number(b.id === 'continue') - Number(a.id === 'continue') || a.id.localeCompare(b.id))[0];
  const winner = replies.get(selected.id)!;
  const root = { action:selected.action, nextInMinutes:value.nextInMinutes, reason:selected.action ? '按本轮意愿和随机系数选中' : '继续原安排' };
  const concreteProgress = typeof winner.progress === 'string' && winner.progress.trim().length >= 4 && winner.progress.length <= 50
    && !/^(?:没有|暂无|暂时没有|没看到|未见)(?:明显)?(?:新进展|新发现|变化|结果)[。！\s]*$/u.test(winner.progress.trim());
  const winnerPaused = selected.threadId && (['pause','none'].includes(winner.thread) || !concreteProgress || typeof winner.outcome !== 'string'
    || sameProgress(winner.progress,selected.recentProgress) || sameProgress(winner.outcome,selected.recentOutcome)) ? selected.threadId : undefined;
  const pauseThread = winnerPaused ?? choices.find(choice=>choice.threadId && replies.get(choice.id)?.thread==='pause')?.threadId;
  let proposal;
  if (!selected.action || winnerPaused) proposal = parseLifeProposal(JSON.stringify({ ...root, action:null,
    reason:pauseThread ? '线索没有新进展，暂缓一天' : root.reason }),false,goalIds,threadIds);
  else {
    if (typeof winner.outcome !== 'string' || !winner.outcome.trim() || winner.outcome.length > 50 ||
        !['open','close','none'].includes(winner.thread) ||
        LIFE_ACTIONS[selected.action].purchase && !winner.purchase) throw Error('获胜行动的结果或结算参数缺失');
    const followUp = winner.thread === 'none' ? undefined : {
      id:selected.threadId, topic:winner.topic ?? selected.threadTopic ?? selected.subject ?? selected.text.slice(0,80),
      next:winner.next, nextAction:winner.thread==='open' && typeof winner.next==='string'
        ? lifeNextAction(winner.next, typeof winner.nextAction==='string' && Object.hasOwn(LIFE_ACTIONS,winner.nextAction)
          ? winner.nextAction : selected.action) : undefined,
      progress:concreteProgress ? winner.progress : undefined,
      status:winner.thread === 'open' ? 'open' : 'closed',
    };
    proposal = parseLifeProposal(JSON.stringify({ ...root, purchase: LIFE_ACTIONS[selected.action].purchase ? winner.purchase : undefined,
      detail:{ activity:LIFE_ACTIONS[selected.action].text + (selected.subject ? `（${selected.subject}）` : ''),
        summary:winner.outcome, feeling:winner.feeling ?? winner.outcome, moodDelta:winner.moodDelta ?? 0, participants:winner.participants ?? ['self'],
        goalId:winner.goalId, step:winner.step, learning:winner.learning, shareThought:winner.shareThought, followUp } }),true,goalIds,threadIds);
  }
  // An incidental observation belongs to the moment, even if "continue" wins.
  // The host supplies the fact itself. The optional text is her own impression.
  const feeling: string = typeof value.notice?.feeling === 'string' ? value.notice.feeling.trim() : '';
  const notice = value.notice?.noticed === true ? { feeling: feeling && feeling.length <= 80 ? feeling : undefined } : undefined;
  return { proposal, pauseThread, notice, selection:{ selected, scores, weightedScore:weighted(selected)/100 } };
}
export function selectedLifeChoice(raw:string,choices:LifeChoice[]) {
  const value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u,'').replace(/\s*```$/u,''));
  if(!Array.isArray(value.preferences)||value.preferences.length!==choices.length)throw Error('Life choices need one preference per candidate');
  const scores=new Map<string,number>();
  for(const row of value.preferences) {
    if(!row||scores.has(row.id)||!choices.some(choice=>choice.id===row.id)||!Number.isFinite(row.score)||row.score<0||row.score>100)throw Error('Invalid life preference');
    scores.set(row.id,row.score);
  }
  const selected=choices.find(choice=>choice.id===value.selectedId);
  const maximum=Math.max(...choices.map(choice=>scores.get(choice.id)!*choice.randomFactor));
  const actionMatches=selected?.source==='chat'?typeof value.action==='string'&&selected.allowedActions?.includes(value.action):selected?.action===value.action;
  if(!selected||scores.get(selected.id)!*selected.randomFactor<maximum-1e-7||!actionMatches)throw Error('Life proposal did not select the highest weighted preference');
  return {selected,scores:Object.fromEntries(scores),weightedScore:Number((scores.get(selected.id)!*selected.randomFactor).toFixed(2))};
}
