import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { encodeQuery, embeddingErrorCode, embeddingProfile } from '../src/embeddings.js';
import { createSemanticMemory } from '../src/semantic-memory.js';

const config={ baseUrl:'http://127.0.0.1',dimensions:3,apiKey:'fixture',model:'fake',queryWorker:true,queryTimeoutMs:400 };
const timing=()=>({requestMs:0,resultWaitMs:0});

test('HTTP exchange finishes even if the chat event loop is busy for longer than the query timeout', async t=>{
  const service=new Worker(`
    const {parentPort}=require('node:worker_threads');
    const server=require('node:http').createServer((req,res)=>{
      let body=''; req.on('data',c=>body+=c);
      req.on('end',()=>{if(JSON.parse(body).input[0]!=='query: 春日')res.writeHead(400);
        res.end(JSON.stringify({data:[{index:0,embedding:[1,0,0]}],usage:{total_tokens:4}}))});
    });
    server.listen(0,'127.0.0.1',()=>parentPort.postMessage(server.address().port));
  `,{eval:true});
  t.after(async()=>{await service.terminate();});
  const [port]=await once(service,'message');
  const settings={...config,baseUrl:'http://127.0.0.1:'+port,queryPrefix:'query: '};
  assert.equal(embeddingProfile({...settings,queryWorker:false}).id,embeddingProfile(settings).id);
  const measurement=timing();
  const answer=encodeQuery(settings,'春日',undefined,measurement);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,850);
  const result=await answer;
  assert.equal(result.tokens,4);
  assert.deepEqual(result.vectors,[[1,0,0]]);
  assert.ok(measurement.resultWaitMs>0);
});

test('abort before and during query does not retry', async t=>{
  const controller=new AbortController();
  const call=encodeQuery(config,'春日',controller.signal,timing());
  controller.abort();
  await assert.rejects(call,e=>embeddingErrorCode(e)==='cancelled');
  await assert.rejects(encodeQuery(config,'春日',controller.signal,timing()),e=>embeddingErrorCode(e)==='cancelled');
});

test('provider body timeout preserves lexical hits and error classification',async t=>{
  const root=mkdtempSync(join(tmpdir(),'memory-test-'));
  const server=createServer((req,res)=>{
    res.writeHead(200,{'content-type':'application/json'});
    res.write('{');
  });
  server.listen(0,'127.0.0.1');
  t.after(()=>{server.closeAllConnections(); server.close();rmSync(root,{recursive:true,force:true});});
  await once(server,'listening');
  const addr=server.address();
  assert.ok(addr && typeof addr!=='string');
  const settings={...config,baseUrl:'http://127.0.0.1:'+addr.port};
  const index=createSemanticMemory(root,'isolated');
  index.sync([{id:'a',kind:'fact',text:'喜欢春日',sourceIds:[],at:Date.now(),provenance:'fixture'}]);
  const original=globalThis.fetch;
  try {
    globalThis.fetch=async()=>new Response(JSON.stringify({data:[{index:0,embedding:[1,0,0]}]}));
    await index.index(settings);
  }finally{globalThis.fetch=original;}
  const result=await index.search('喜欢春日',{config:settings,force:true});
  assert.equal(result.status,'lexical_fallback');
  assert.equal(result.fallbackReason,'timeout');
  assert.equal(result.hits[0].id,'a');
});
