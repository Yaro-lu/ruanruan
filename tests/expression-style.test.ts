import test from 'node:test';
import assert from 'node:assert/strict';
import { hasUnicodeEmoji, expressionHints, limitWechatExpressions } from '../src/wechat/expression.js';

test('character format detects pictographs, joined emoji, flags, modifiers and keycaps', () => {
  for (const value of ['哈哈😂', '🤣', '❤️', '❤', '👩‍💻', '👨‍👩‍👧‍👦', '🇨🇳', '🏽', '1️⃣', '#️⃣', '☀', '©️', '™️'])
    assert.equal(hasUnicodeEmoji(value), true, value);
});

test('native WeChat expressions, assets, ordinary numbers and text symbols stay allowed', () => {
  for (const value of ['[捂脸]', '哈哈[偷笑][旺柴]', '[[ASSET:fixture-123]]', '2026年11月9日 10:30，余额25.50元',
    '1+2=3 #标题 *文字*', '20℃ ×2 ©2026 ™ ®', '你好。']) assert.equal(hasUnicodeEmoji(value), false, value);
  assert.equal(expressionHints('[捂脸]')[0]?.name, '捂脸');
});

test('the same-label streak counts each outgoing bubble and leaves other labels and text alone', () => {
  const limited = limitWechatExpressions(['又来[旺柴]', '好吧[旺柴][偷笑]', '嘿[旺柴]'], ['先前[旺柴]']);
  assert.deepEqual(limited.texts, ['又来[旺柴]', '好吧[偷笑]', '嘿[旺柴]']);
  assert.deepEqual([...limited.removed], ['旺柴']);
});

test('a fifth expression bubble retains bracketed text and assets and drops an empty bubble', () => {
  const history = ['[偷笑]', '[捂脸]', '哦[害羞]', '走了[挥手][再见]'];
  assert.deepEqual(limitWechatExpressions(['[握手]', '文字[待确认] [[ASSET:test]][抱拳]', '嗯[微笑]'], history).texts,
    ['文字[待确认] [[ASSET:test]]', '嗯[微笑]']);
});
