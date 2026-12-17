import { test } from 'node:test';
import assert from 'node:assert/strict';
import {format,adaptText} from './character-structured.mjs';
import {CHARACTER_STATE_MARKER as marker,parseCharacterReply} from '../dist-desktop/src/character-turn.js';
import {CHAT_BREAK as separator} from '../dist-desktop/src/persona.js';
import {verifiedAnswers} from '../dist-desktop/src/desktop/request-ledger.js';

const ctx={user:'头发染的啥色？平时咋扎？',requests:2,marker,separator};
const sample={mode:'reply',messages:['荧光绿','高马尾'],intent:'chat',effect:'none',pauseMinutes:0,
  answers:[],state:[],boundaries:[],relationships:[]};
const run=(v={},context=ctx)=>adaptText(JSON.stringify({...sample,...v}),context);
test('strict response format and project parser round trip',()=>{
  assert.equal(format.strict,true);
  const answers=[{request:1,parts:[1],disposition:'answer'},{request:2,parts:[2],disposition:'answer'}];
  const r=parseCharacterReply(run({answers,state:[{key:'activity',text:'扎发',part:2,validForMinutes:5}]}),true);
  assert.deepEqual(verifiedAnswers(r.answers,{items:[{},{}]},2),answers);
  assert.equal(r.reply,'荧光绿\n'+separator+'\n高马尾');
  assert.equal(r.update.social.userQuote,ctx.user);
  assert.equal(r.update.state[0].replyQuote,'高马尾');
});
test('quiet carries current source and has no visible text',()=>{
  const r=parseCharacterReply(run({mode:'quiet',messages:[]}));
  assert.equal(r.reply,'');
  assert.equal(r.update.social.mode,'quiet');
  assert.equal(r.update.social.userQuote,ctx.user);
});
test('pause, scope and relationship bind to the right message',()=>{
  const r=parseCharacterReply(run({mode:'pause',pauseMinutes:5,
    boundaries:[{topic:'发色',meaning:'不聊',part:2,scope:'topic',sharing:'limited'}],
    relationships:[{topic:'发型',meaning:'了解',part:1,axis:'trust',effect:'learned'}]}));
  assert.equal(r.update.social.minutes,5);
  assert.equal(r.update.stance.replyQuote,'高马尾');
  assert.equal(r.update.stance.kind,'boundary');
  assert.equal(r.update.relationship[0].replyQuote,'荧光绿');
});
const answer={request:1,parts:[1],disposition:'answer'};
const state={key:'feeling',text:'开心',part:1,validForMinutes:15};
for(const [title,overrides] of Object.entries({
  'unexpected output':{comment:'hidden'}, 'missing field':{state:undefined},
  'wrong type':{intent:null},'explicit tool action':{imageRequestId:'foo'},
  'no speech':{messages:[]},'quiet with speech':{mode:'quiet'},
  'quiet with changes':{mode:'quiet',messages:[],state:[state]},
  'blank':{messages:[' ']},'too many bubbles':{messages:Array(5).fill('a')},
  'fake asset':{messages:['[[ASSET:123]]']},'marker':{messages:[marker+'{}']},
  'inline delimiter':{messages:['x\n'+separator+'\ny']},'plain quiet':{messages:['quiet']},
  'invalid intent':{intent:'custom'},'pause too long':{mode:'pause',pauseMinutes:121},
  'fake request':{answers:[{...answer,request:3}]},'duplicate':{answers:[answer,answer]},
  'unknown field':{answers:[{...answer,sent:true}]},'empty parts':{answers:[{...answer,parts:[]}]},
  'invalid part':{answers:[{...answer,parts:[3]}]},'duration too long':{state:[{...state,validForMinutes:241}]},
  'duplicate state':{state:[state,state]},'unbound quote':{state:[{...state,part:0}]},
  'invented evidence':{state:[{...state,replyQuote:'invented'}]},
}))test('reject '+title,()=>assert.throws(()=>run(overrides)));
test('invalid wire text and unmatched input stay out of visible body',()=>{
  assert.throws(()=>adaptText('no json',ctx));
  assert.throws(()=>run({},{...ctx,user:' '}));
  assert.throws(()=>run({answers:[answer]},{...ctx,requests:0}));
});
