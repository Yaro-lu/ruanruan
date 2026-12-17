import {DatabaseSync} from 'node:sqlite';
import {existsSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from './constants.js';

export const SLEEP_HEARTBEAT_MS=2*3600000;
export const SLEEP_WAKE_MESSAGES=3;
export const SLEEP_WAKE_WINDOW_MS=5*60000;
type RoomWorld={awareness?:{lastSpokeAt:number;awakeUntil:number};resources?:{energy:number};activity?:{source:string;text:string;until:number;energyMode?:string}};
export function sleepStatus(now:number,world?:RoomWorld) {
  const local=new Date(now+8*3600000),day=local.toISOString().slice(0,10),hour=local.getUTCHours();
  const midnight=Date.parse(`${day}T00:00:00+08:00`);
  const start=midnight+(hour<8?-3600000:23*3600000);
  const end=start+9*3600000;
  const activity=world?.activity;
  const awakeUntil=Math.max(world?.awareness?.awakeUntil??0,
    activity&&activity.source!=='simulated_routine'&&!/睡|晚安|上床/u.test(activity.text)?activity.until:0);
  const sleeping=now>=start&&now<end&&now>=awakeUntil;
  const lastMorning=midnight+(hour<8?-16:8)*3600000;
  return {sleeping,start,end,awakeUntil,
    groupsSince:hour>=23||hour<8?Math.max(lastMorning,world?.awareness?.lastSpokeAt??0):lastMorning};
}
export function roomAvailability(now:number,world?:RoomWorld) {
  const activity=world?.activity;
  // Borrow only coarse availability from the same snapshot as the sleep gate.
  const occupied=!!activity && activity.until>now && (activity.energyMode==='work' ||
    activity.energyMode==='commute' || (world?.resources?.energy??0)<-10);
  return {...sleepStatus(now,world),occupied};
}
export function readSleepStatus(directory=join(DATA_DIR,'character-life'),now=Date.now()) {
  const path=join(directory,'life.sqlite3');
  if(!existsSync(path))return roomAvailability(now);
  let db:DatabaseSync|undefined;
  try {
    db=new DatabaseSync(path,{readOnly:true});db.exec('PRAGMA busy_timeout=100');
    const row=db.prepare("SELECT value FROM state WHERE key='world'").get();
    return roomAvailability(now,row?JSON.parse(String(row.value)):undefined);
  } catch {return roomAvailability(now);} finally {db?.close();}
}

// Only new source events count. Re-reading a media update or restarting the
// bridge cannot count the same message again or join two different people.
export function createSleepInbox(directory=DATA_DIR) {
  function accept(account:string,person:string,id:string,at:number,now=Date.now()) {
    mkdirSync(directory,{recursive:true,mode:0o700});
    const db=new DatabaseSync(join(directory,'sleep-inbox.sqlite3'));
    try {
      db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS messages(account TEXT,person TEXT,id TEXT,at INTEGER,consumed INTEGER DEFAULT 0,PRIMARY KEY(account,person,id)); BEGIN IMMEDIATE');
      db.prepare('DELETE FROM messages WHERE at<?').run(now-SLEEP_WAKE_WINDOW_MS);
      if(at<now-SLEEP_WAKE_WINDOW_MS||at>now+1000) {db.exec('COMMIT');return [];}
      const inserted=db.prepare('INSERT OR IGNORE INTO messages(account,person,id,at) VALUES(?,?,?,?)').run(account,person,id,at);
      if(!inserted.changes){db.exec('COMMIT');return [];}
      const rows=db.prepare('SELECT id FROM messages WHERE account=? AND person=? AND consumed=0 ORDER BY at,rowid').all(account,person);
      if(rows.length<SLEEP_WAKE_MESSAGES){db.exec('COMMIT');return [];}
      // Retain consumed IDs for deduplication until this burst expires.
      db.prepare('UPDATE messages SET consumed=1 WHERE account=? AND person=? AND consumed=0').run(account,person);
      db.exec('COMMIT');return rows.map(row=>String(row.id));
    } catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}finally{db.close();}
  }
  return {accept};
}
