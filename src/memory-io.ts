import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

type Sample = { device:string; active:number; busyMs:number; weightedMs:number; at:number };

// Observe the whole physical disk of this volume. No disk polling timer, no
// shell command, and no inference from unrelated disks or from the time of day.
function diskSample(directory:string):Sample|undefined {
  if(process.platform!=='linux')return;
  const dev=statSync(directory,{bigint:true}).dev;
  const major=(dev>>8n)&0xfffn, minor=(dev&0xffn)|((dev>>12n)&0xfff00n);
  const path=realpathSync('/sys/dev/block/'+major+':'+minor);
  const device=existsSync(join(path,'partition'))?dirname(path):path;
  if(readFileSync(join(device,'queue/rotational'),'utf8').trim()!=='1')return;
  const fields=readFileSync(join(device,'stat'),'utf8').trim().split(/\s+/u);
  const [active,busyMs,weightedMs]=fields.slice(8,11).map(Number);
  if(![active,busyMs,weightedMs].every(n=>Number.isSafeInteger(n)&&n>=0))return;
  return {device,active,busyMs,weightedMs,at:performance.now()};
}

// Delay only ordinary refreshes. The existing queue coalesces 'more' for
// 30 seconds. Even under continuous load allow the next batch after 2 min.
export function createIndexPressure(directory:string,sample:()=>Sample|undefined=()=>diskSample(directory)) {
  const held=new Map<string,number>();
  const read=()=>{try{return sample();}catch{return undefined;}};
  let previous=read();
  return (id:string)=>{
    const prior=previous, now=previous=read();
    let congested=false;
    if(now){
      // A long gap between batches says little about current activity.
      // Use concurrent outstanding requests if no recent interval is available.
      const elapsed=prior?now.at-prior.at:0;
      if(prior&&prior.device===now.device&&elapsed>=1000&&elapsed<=60000&&
        now.busyMs>=prior.busyMs&&now.weightedMs>=prior.weightedMs){
        congested=now.busyMs-prior.busyMs>=elapsed*0.60 && now.weightedMs-prior.weightedMs>=elapsed;
      }else congested=now.active>=2;
    }
    if(now&&congested){
      const since=held.get(id)??now.at;
      if(now.at>=since&&now.at-since<120000){held.set(id,since);return true;}
    }
    held.delete(id);
    return false;
  };
}
