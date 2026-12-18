import {checkPendingMemory} from '../memory-delivery.js';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { createConversationStore, type ConversationProfile, type ConversationMemoryPolicy } from '../conversation.js';
import { logger } from '../logger.js';
import type { ChannelCallbacks, SendMediaOptions, WechatChannel, WechatSender } from '../wechat/channel.js';
import { SendRejected, SendSuperseded, type SendAcknowledgement } from '../wechat/receipt.js';
import { MessageItemType, MessageState, MessageType } from '../wechat/types.js';
import { loadDesktopConfig, requireDesktopEnabled, type DesktopConfig } from './config.js';
import { createDesktopStore, type DesktopDelivery, type DesktopQueueStatusReader } from './store.js';
import { createRoomStore } from './room-context.js';
import { deploymentHeld } from './deployment-hold.js';
import { databaseSourceId } from './database-proof.js';
import { dirname, join } from 'node:path';
import {readSleepStatus} from '../sleep-policy.js';

export function createDesktopSender(config: DesktopConfig, options: {
  beforeAuthorize?: () => void;
  beforeSend?: (readQueue?: DesktopQueueStatusReader) => void;
  store?: ReturnType<typeof createDesktopStore>; journalDirectory?: string; journalAccountId?: string; pollMs?: number; receiptTimeoutMs?: number; mention?: {username:string;name:string}|null; participantId?:string;
} = {}): WechatSender {
  const store = options.store ?? createDesktopStore(config);
  const context = new AsyncLocalStorage<{ thread?: string; profile: ConversationProfile; memoryPolicy?: ConversationMemoryPolicy }>();
  async function send(...args:Parameters<typeof deliver>):Promise<SendAcknowledgement> {
    // Closing the last SQLite connection checkpoints the WAL. Keep a read-only
    // handle on our queue for this one delivery so enqueue, claim, authorize
    // and receipt can each commit without also tearing down the WAL. No open
    // transaction or pinned snapshot. No change to synchronous or auto-checkpoint.
    let queue:DatabaseSync|undefined;
    if(config.database && existsSync(store.path)) {
      try {
        queue=new DatabaseSync(store.path,{readOnly:true});
        queue.prepare('SELECT 1 FROM ui_lease LIMIT 1').get();
      } catch {
        // Optimization only. Schema bootstrap and error handling belong to the store.
        try { queue?.close(); } catch {}
        queue=undefined;
      }
    }
    try { return await deliver(...args); }
    finally {
      // A cleanup error must never turn a confirmed send into a retry.
      try { queue?.close(); } catch { logger.warn('Desktop queue reader cleanup deferred'); }
    }
  }
  async function deliver(peerId: string, token: string, kind: 'text' | 'image' | 'video', value: string,
    clientId = `wcc-${randomUUID()}`, beforeSend?: () => void, mentionOnly = false, preflight?:()=>void): Promise<SendAcknowledgement> {
    checkPendingMemory();
    options.beforeSend?.();
    const guard = (readQueue: DesktopQueueStatusReader) => {
      options.beforeSend?.(readQueue);
      beforeSend?.();
    };
    const current = context.getStore() ?? { profile: 'control' as const };
    const task = store.enqueue({ peerId, clientId, kind, context: token, thread:current.thread, profile:current.profile, mention:options.mention,
      ...(kind === 'text' ? { text: value, mentionOnly } : { file: value }) });
    let deadline = Date.now() + (options.receiptTimeoutMs ?? 180_000);
    let result: DesktopDelivery;
    while (true) {
      result = store.getDelivery(task.id);
      // Exceptional visual recovery has a bounded, explicitly extended lease.
      // Its sender must keep waiting for that same delivery's real receipt.
      if (result.status === 'ready' && 'recoveryExtended' in result && result.recoveryExtended === true
        && Number.isFinite(result.leaseUntil)) deadline = Math.max(deadline, result.leaseUntil! + 5000);
      if (result.status === 'queued' && options.beforeSend) {
        try { options.beforeSend(); } catch(e) { store.cancelUnsent(task.id,'Proactive delivery cancelled before authorization'); throw e; }
      }
      if (result.status === 'claimed') {
        // Recheck mode changes/cancellation immediately before the GUI operator
        // can act, rather than authorizing an image when it first enters a queue.
        try { checkPendingMemory(); preflight?.(); options.beforeAuthorize?.(); store.authorizeDelivery(task.id, guard); }
        catch (e) { store.cancelUnsent(task.id, 'Delivery cancelled before UI authorization'); throw e; }
        continue;
      }
      if (['sent','rejected','uncertain','cancelled'].includes(result.status)) break;
      if (Date.now() >= deadline) {
        result = store.cancelUnsent(task.id, 'Desktop send receipt timed out; inspect the UI before resending');
        break;
      }
      // The operator waits for authorization before touching the UI. Poll
      // promptly through that handshake, then back off while waiting for proof.
      await pause(options.pollMs ?? (result.status==='queued' ? 75 : 200));
    }
    if (result.status !== 'sent') {
      if (result.cancelCause === 'superseded') throw new SendSuperseded(result.error!);
      if (result.status === 'cancelled' || result.status === 'rejected') throw new SendRejected(result.error || '桌面微信尚未发送');
      throw new Error(result.error || '桌面微信发送结果不确定，请先核对界面');
    }
    if (!result.evidence) throw new Error('Desktop delivery has no confirmation evidence');
    const item = kind === 'text' ? { type: MessageItemType.TEXT, text_item: { text: value } }
      : { type: kind === 'image' ? MessageItemType.IMAGE : MessageItemType.VIDEO };
    try {
      createConversationStore(options.journalAccountId??config.accountId, peerId, options.journalDirectory).record('out', {
        from_user_id: config.accountId, to_user_id: peerId, client_id: clientId,
        message_type: MessageType.BOT, message_state: MessageState.FINISH, item_list: [item],
        desktop_receipt: result.evidence,
        ...(current.memoryPolicy ? { memoryPolicy: current.memoryPolicy } : {}),
      }, result.evidence.observedAt, current.thread, current.profile);
    } catch { logger.error('Desktop send confirmed but journal unavailable; do not resend'); }
    const contact=config.contacts.find(c=>c.peerId===peerId),proof=result.evidence.database;
    if(current.profile==='companion'&&contact?.kind==='group'&&contact.username&&config.database&&proof) {
      try {
        // The reader marks self messages context-only to avoid replying to
        // ourselves. A confirmed send is a separate fact and opens the room's
        // active window immediately, even if that row was imported as baseline.
        createRoomStore(config.queueDirectory).record({id:databaseSourceId(proof),roomId:contact.username,
          roomName:contact.uiLabel,actorId:config.database.selfUsername,actorName:'阮阮',self:true,
          at:proof.createdAt,text:proof.displayText??(proof.text|| (kind==='text'?value:kind==='image'?'[图片]':'[视频]')),
          kind,mentions:proof.atUsernames,baseline:false,
          ...(kind!=='text'?{media:{kind,key:proof.fileMd5??clientId,localPath:value,status:'available' as const}}:{})},options.participantId);
      } catch { logger.error('Desktop group send confirmed but active conversation state unavailable; do not resend'); }
    }
    // Database mode also verifies a new server-acknowledged outgoing row.
    // Neither that acknowledgement nor a screenshot is a read receipt.
    return { messageIdPresent: !!result.evidence.database?.serverId, desktopEvidence: result.evidence };
  }
  const media = (kind: 'image' | 'video') => async (peerId: string, token: string, path: string, opts: SendMediaOptions = {}) => {
    const clientId = opts.clientId ?? `wcc-${randomUUID()}`;
    const acknowledgement = await send(peerId, token, kind, path, clientId, opts.beforeSend,false,opts.preflight);
    if (opts.notifyRecipient !== false && options.mention!==null && (options.mention||config.contacts.find(c=>c.peerId===peerId)?.actorUsername) && config.contacts.find(c => c.peerId === peerId)?.kind === 'group') {
      try { await send(peerId, token, 'text', '', clientId + '-mention', undefined, true); }
      catch (error) {
        // The attachment is already confirmed and journaled. A notification
        // failure must never turn that image into an uncertain, repeatable send.
        logger.warn('Group member notification failed after confirmed media', {clientId,error:String(error).slice(0,300)});
      }
    }
    return acknowledgement;
  };
  return {
    sendText: (peer, token, text, client) => send(peer, token, 'text', text, client),
    sendImage: media('image'), sendVideo: media('video'),
    inThread: (thread, action, profile = 'control', memoryPolicy) => context.run({ thread, profile, memoryPolicy }, action),
    forConversation: (storageAccountId,mention,participantId) => createDesktopSender(config,{...options,store,journalAccountId:storageAccountId,participantId,...(mention!==undefined?{mention}:{})}),
    startTyping: () => ({ stop: async () => {} }),
  };
}

export function createDesktopMonitor(config: DesktopConfig, callbacks: ChannelCallbacks, options: {
  store?: ReturnType<typeof createDesktopStore>; pollMs?: number; reloadConfig?: () => DesktopConfig;
} = {}) {
  const store = options.store ?? createDesktopStore(config), controller = new AbortController();
  const rooms=createRoomStore(config.queueDirectory);
  // A busy SQLite snapshot can fail before a message has been claimed.
  // Retry only polling operations. Never retry callbacks, completion or sends.
  async function pollQueue<T>(read:()=>T,stopped:T):Promise<T> {
    for(let retry=0;!controller.signal.aborted;retry++){
      try{return read();}
      catch(error){
        const code=(error as {errcode?:number})?.errcode;
        if(typeof code!=='number'||(code&255)!==5||retry>=2)throw error;
        logger.warn('Desktop inbox busy; retrying poll',{retry:retry+1});
        try{await pause(100*(retry+1),undefined,{signal:controller.signal});}
        catch(e){if(!controller.signal.aborted)throw e;}
      }
    }
    return stopped;
  }
  let nextStandbyCheck=0,wasSleeping=false;
  return {
    async run() {
      requireDesktopEnabled(config);
      while (!controller.signal.aborted) {
        if (deploymentHeld(join(dirname(config.queueDirectory), 'auto-repair', 'deploy-hold.json'))) {
          try { await pause(options.pollMs ?? 250, undefined, { signal: controller.signal }); }
          catch (e) { if (!controller.signal.aborted) throw e; }
          continue;
        }
        if (options.reloadConfig) Object.assign(config,options.reloadConfig());
        if(Date.now()>=nextStandbyCheck) {
          nextStandbyCheck=Date.now()+1000;
          const sleep=readSleepStatus(join(dirname(config.queueDirectory),'app','character-life'));
          if(sleep.sleeping&&!wasSleeping)rooms.suspend();
          wasSleeping=sleep.sleeping;
          if(!sleep.sleeping&&!await pollQueue(()=>store.status().paused,true))for(const due of rooms.due(Date.now(),sleep.groupsSince)) {
            if(store.processorRooms().includes(due.roomId))continue;
            const message=store.storedIncoming(due.eventId);
            if(message)try { await callbacks.onMessage({...message,scheduledRoomCheck:true}); }
            catch(error) { logger.error('Scheduled room check failed', {room:due.roomId,error:String(error).slice(0,200)}); }
          }
        }
        const next = await pollQueue(()=>store.takeIncoming(),undefined);
        if (next) {
          try { await callbacks.onMessage(next.message); store.finishIncoming(next.seq); }
          catch (e) { store.finishIncoming(next.seq, e instanceof Error ? e.message : String(e)); }
        } else {
          try { await pause(options.pollMs ?? 250, undefined, { signal: controller.signal }); }
          catch (e) { if (!controller.signal.aborted) throw e; }
        }
      }
    },
    stop() { controller.abort(); },
  };
}

export function createDesktopChannel(config = loadDesktopConfig()): WechatChannel {
  requireDesktopEnabled(config);
  return {
    account: { accountId: config.accountId, userId: config.ownerPeerId, transport: 'desktop',entryRole:'character' },
    sender: createDesktopSender(config),
    createMonitor: callbacks => createDesktopMonitor(config, callbacks, {reloadConfig:loadDesktopConfig}),
  };
}
