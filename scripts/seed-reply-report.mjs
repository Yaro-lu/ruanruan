// Offline rendering only. Exports generated dialogue and metadata, no system prompt.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomInt} from 'node:crypto';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';

import { resolveCharacterMedia } from '../dist-desktop/src/character-media.js';
import { planChatReply } from '../dist-desktop/src/utils/chat-reply.js';
import { parseCharacterReply } from '../dist-desktop/src/character-turn.js';

const [directory,destination,baseline]=process.argv.slice(2);
assert(directory && destination,'Usage: node scripts/seed-reply-report.mjs RESULT_DIR NEW_FILE.html [BASELINE_DIR]');
const read=(dir,name)=>JSON.parse(readFileSync(join(dir,name+'.json'),'utf8'));
const suite=read(directory,'suite');
assert.equal(suite.models.length,2);
const labels=['Character','2.1 Lite'];
function response(dir,item,i,j){
  const raw=read(dir,i+'-'+j);
  assert.equal(raw.model,suite.models[j]);
  const parsed=parseCharacterReply(raw.raw,item.group,item.group);
  const selected=resolveCharacterMedia({replyText:parsed.reply});
  const {messages}=planChatReply(selected.text,true);
  const result=read(dir,'check-'+i+'-'+j);
  // A rejected response never enters the application parser. Diagnostics for
  // an empty placeholder would otherwise suggest a second independent failure.
  if(raw.rejection)result.issues=[raw.rejection];
  return {...raw,...result,messages};
}
function comparison(label,names,choices){
  const order=suite.cases.map((_,i)=>i%2);
  for(let k=order.length-1;k>0;k--){
    const j=randomInt(k+1);
    [order[j],order[k]]=[order[k],order[j]];
  }
  const cases=suite.cases.map((item,i)=>({...item,pair:[order[i],1-order[i]].map(j=>{
    const [dir,model]=choices[j];
    return {...response(dir,item,i,model),j};
  })}));
  return {label,names,cases};
}
const panels=[comparison(suite.structured?'结构化 · 两款对比':'两款对比',labels,[[directory,0],[directory,1]])];
if(baseline){
  const prior=read(baseline,'suite');
  assert(suite.structured&&!prior.structured);
  for(const key of ['cases','models','promptSha256'])assert.deepEqual(suite[key],prior[key]);
  labels.forEach((label,j)=>panels.push(comparison(label+' · 前后',['原协议','结构化'],[[baseline,j],[directory,j]])));
}
const layout=readFileSync(fileURLToPath(new URL('./seed-reply-report.html',import.meta.url)),'utf8');
const data=JSON.stringify({panels,models:suite.models,edition:suite.edition}).replaceAll('<','\\u003c');
writeFileSync(destination,layout.replace('__RESULTS__',()=>data),{mode:0o600,flag:'wx'});
