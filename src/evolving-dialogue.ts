import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {DialogueAdapter} from './dialogue-draft.js';
import {tokenUsage} from './usage.js';

const endpoint='https://ark.cn-beijing.volces.com/api/v3/responses';

export function evolvingAdapter(cfg:Record<string,unknown>,dir:string):DialogueAdapter|undefined {
  const deployment=cfg.endpoint;
  if(typeof deployment!=='string'||!/^ep-\d{14}-[a-z0-9]+$/.test(deployment))return;
  return {
    provider:'ark',model:'doubao-seed-evolving-latest-version',thinking:'disabled',
    async generate({system,text,schema,signal,cacheId}){
      let apiKey:string;
      try{
        apiKey=JSON.parse(readFileSync(join(dir,'providers','evolving.json'),'utf8')).apiKey;
        if(typeof apiKey!=='string'||!/^ark-[\w-]+$/.test(apiKey))throw Error();
      }catch{return {error:'credentials'};}
      const res=await fetch(endpoint,{method:'POST',redirect:'error',signal,
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+apiKey,'X-Prompt-Cache-Id':cacheId(apiKey)},
        body:JSON.stringify({model:deployment,store:false,max_output_tokens:2400,thinking:{type:'disabled'},
          input:[{role:'system',content:system},{role:'user',content:[{type:'input_text',text}]}],
          text:{format:{type:'json_schema',name:'ruanruan_turn',strict:true,schema}}})});
      const body=await res.json().catch(()=>null) as any;
      const meta={http:res.status,usage:body?.usage};
      if(!res.ok)return {...meta,error:'http_error'};
      if(body?.status!=='completed')return {...meta,error:'invalid_response'};
      if(typeof body.model!=='string'||!/^doubao-seed-evolving(?:-[\w-]+)?$/.test(body.model))
        return {...meta,error:'unexpected_model'};
      if((body.thinking?.type&&body.thinking.type!=='disabled')||tokenUsage(body.usage).reasoningOutputTokens)
        return {...meta,error:'unexpected_thinking'};
      const raw=Array.isArray(body.output)?body.output.filter((v:any)=>v?.type==='message').flatMap((v:any)=>v.content)
        .filter((v:any)=>v?.type==='output_text').map((v:any)=>v.text).join('').trim():'';
      return {...meta,model:body.model,raw};
    },
  };
}
