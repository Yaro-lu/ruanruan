import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {generateCodexImage} from '../src/codex/image-generation.js';
import type {runAppServerCodex} from '../src/codex/app-server.js';

test('Codex image generation is ephemeral, uses login-backed native tools and confirms the reference bytes',async t=>{
 const root=mkdtempSync(join(tmpdir(),'codex-image-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const reference=join(root,'history.jpg'),output=join(root,'output.png');
 const bytes=await sharp({create:{width:48,height:48,channels:3,background:'blue'}}).png().toBuffer();
 writeFileSync(reference,bytes);
 const run:typeof runAppServerCodex=async(options,socket)=>{
  assert.equal(socket,'fake.sock');assert.equal(options.ephemeral,true);assert.equal(options.profile,'consolidation');
  assert.equal(options.modelProvider,'openai');assert.equal(options.mode,'plan');assert.equal(options.conversation,undefined);
  assert.equal(options.threadConfig?.['features.image_generation'],true);assert.equal(options.threadConfig?.['features.shell_tool'],false);
  assert.deepEqual(options.images,[reference]);assert.match(options.prompt,/history\.jpg/);
  writeFileSync(output,bytes);
  options.onEvent?.({type:'item.completed',item:{type:'image_generation',savedPath:output,generationId:'native-image-1',
   inputImages:[{path:reference,sha256:createHash('sha256').update(bytes).digest('hex')}]}});
  return{replyText:'完成',commands:[],fileChanges:[],inputTokens:10,outputTokens:2};
 };
 const result=await generateCodexImage({prompt:'same adult fictional character',images:[reference],cwd:root,model:'gpt-6.1-sol',socket:'fake.sock'},run);
 assert.deepEqual(result.bytes,bytes);assert.equal(result.generationId,'native-image-1');assert.equal(result.usage.transport,'codex');
});

test('unconfirmed native image output and usage limits never produce a sendable image or API fallback',async t=>{
 const root=mkdtempSync(join(tmpdir(),'codex-image-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const reference=join(root,'history.jpg');writeFileSync(reference,'reference bytes');
 const options={prompt:'image',images:[reference],cwd:root,model:'gpt-6.1-sol',socket:'fake.sock'};
 const empty:typeof runAppServerCodex=async()=>({replyText:'done',commands:[],fileChanges:[]});
 await assert.rejects(generateCodexImage(options,empty),/did not confirm/);
 const limited:typeof runAppServerCodex=async opts=>{
  opts.onEvent?.({type:'item.completed',item:{type:'image_generation',failure:{type:'usageLimitExceeded'}}});
  return{replyText:'limit',commands:[],fileChanges:[]};
 };
 await assert.rejects(generateCodexImage(options,limited),/usageLimitExceeded/);
 const wrongReference:typeof runAppServerCodex=async opts=>{
  const output=join(root,'output.png');writeFileSync(output,Buffer.alloc(200));
  opts.onEvent?.({type:'item.completed',item:{type:'image_generation',savedPath:output,inputImages:[]}});
  return{replyText:'done',commands:[],fileChanges:[]};
 };
 await assert.rejects(generateCodexImage(options,wrongReference),/reference provenance/);
});
