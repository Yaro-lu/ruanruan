import type { CodexRunOptions, CodexRunResult } from './codex/bridge.js';
import { validSocialDecision } from './character-metrics.js';

// Both sides must be a short social exchange. A short "好" in response to a
// factual question, action request or memory claim is not automatically safe.
const phrase = /^(?:(?:早上好|早安|早|你好|嗨|哈喽|晚安|拜拜|再见|谢谢(?:你)?|不客气|嗯嗯|嗯|好(?:的|哒)?|行|哈{2,8})(?:呀|啊|啦|哦|噢|呢|哟)?|\[(?:微笑|呲牙|偷笑|捂脸|破涕为笑|调皮|害羞|握手|抱拳)\])+$/u;
function simpleText(text: string) {
  return text.length <= 40 && phrase.test(text.replace(/[\s，。！!、,.～~？?]/gu, ''));
}
export function canSkipFactReview(options: CodexRunOptions, draft: CodexRunResult, inputs: string[]): boolean {
  if (draft.structuredFallback || !inputs.length || !inputs.every(simpleText) || !simpleText(draft.replyText)
    || draft.error || draft.superseded || draft.replyDisposition || options.signal?.aborted
    || options.images?.length || draft.observedImages?.length || draft.recognizedMedia?.length
    || draft.toolCalls !== 0 || draft.commands.length || draft.fileChanges.length || draft.mediaCandidates?.length
    || draft.imageRequests?.length || draft.crossDeliveries?.length || draft.memoryForgotten
    || draft.recalledMemory?.length || draft.recalledRoomContext?.length || draft.fishingEvidence?.length
    || draft.taskProgress||options.turnFacts?.dialogue?.images.some(i=>i.stage!=='sent'&&i.stage!=='cancelled')
    || (options.requestTurn?.scope.evidence&&options.referencedContext)) return false;
  const update = draft.characterUpdate;
  if (!update) return true;
  // Empty arrays are harmless; all actual state/relationship/media changes keep M2.
  if (Object.entries(update).some(([key, value]) => key !== 'social' && value !== undefined
    && !(['state', 'relationship'].includes(key) && Array.isArray(value) && value.length === 0))) return false;
  const social = update.social;
  return !social || validSocialDecision(social) && social.mode === 'reply' && social.effect === 'none'
    && ['chat', 'joke', 'closing'].includes(social.intent)
    && inputs.some(input => input.includes(social.userQuote))
    && Object.keys(social).every(key => ['mode', 'effect', 'intent', 'userQuote'].includes(key));
}
