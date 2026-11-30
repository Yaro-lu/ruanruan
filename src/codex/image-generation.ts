import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { runAppServerCodex } from './app-server.js';
import { COMPANION_CONFIG } from '../companion-profile.js';

export async function generateCodexImage(options: {
  prompt: string; images: string[]; cwd: string; model: string; socket: string;
}, run = runAppServerCodex) {
  const startedAt = Date.now();
  const expected = options.images.map(path => createHash('sha256').update(readFileSync(path)).digest('hex'));
  const completed: any[] = [];
  const result = await run({
    profile: 'consolidation', ephemeral: true, model: options.model, modelProvider: 'openai',
    mode: 'plan', cwd: options.cwd, reasoningEffort: 'low', serviceTier: 'default', timeoutMs: 300000,
    baseInstructions: '你是后台图片生成器。只使用内置 image_gen 生图，严格使用本轮附带的参考图，生成且只生成一张图片。不要使用 shell、文件编辑、浏览器、API 脚本或其他工具，不发送微信。工具完成后只回复完成；图片保存和投递由外层程序处理。',
    developerInstructions: '本轮参考图按输入顺序提供，图一是同一虚构成年人物的历史照片，只用于人物身份；如有图二，它是固定场景参考。调用 image_gen 时使用这些图片作为参考，不引用三视图或表情图。必须把本轮 Current appearance 的已生效发色、发型及 Camera setup 的拍摄视角和持机方式约束传入生图工具；记忆造型优先于旧照片、场景旧描述和默认人物外貌。按新造型与所选视角重构，不照搬旧发型或第三方机位。失败时如实结束，不尝试其他渠道。',
    threadConfig: { ...COMPANION_CONFIG, 'features.image_generation': true, web_search: 'disabled' },
    images: options.images, prompt: `${options.prompt}\n\nReference files, in the same order as the attached images:\n${JSON.stringify(options.images)}\nUse exactly these reference images in the built-in image_gen call.`,
    onEvent(event) {
      if(event.type==='item.completed'&&event.item?.type==='image_generation')completed.push(event.item);
    },
  }, options.socket);
  if(result.error)throw Error(`Codex image generation failed: ${result.error.slice(0,180)}`);
  const failure=completed.find(item=>item.failure)?.failure;
  if(failure)throw Error(`Codex image generation failed: ${failure.type??'native image failure'}`);
  if(completed.length!==1||typeof completed[0].savedPath!=='string')
    throw Error(`Codex did not confirm one generated image${result.replyText?`: ${result.replyText.slice(0,160)}`:''}`);
  const image=completed[0],path=image.savedPath;
  if(!isAbsolute(path))throw Error('Codex generated image path is not absolute');
  const stat=statSync(path);
  if(!stat.isFile()||stat.size<100||stat.size>50*1024*1024||stat.mtimeMs<startedAt-2000)
    throw Error('Codex generated image file was not confirmed as new');
  const observed=new Set((image.inputImages??[]).map((input:any)=>input.sha256));
  if(!expected.every(hash=>observed.has(hash)))throw Error('Codex image reference provenance was not confirmed');
  return {bytes:readFileSync(path),generationId:image.generationId??undefined,
    usage:{transport:'codex',inputTokens:result.inputTokens,outputTokens:result.outputTokens},
    inputImages:image.inputImages,elapsedMs:Date.now()-startedAt};
}
