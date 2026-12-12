import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLiteraryReviewPrompt } from '../src/literaryPrompts.ts';

const input = (reviewFocus, styleReviewScope) => buildLiteraryReviewPrompt({
  body: { target: 'zh', chapterTitle: 'Regression passage', styleReviewScope },
  segments: [{ id: 's1', source: 'A long sentence with several clauses.', draft: '一条带有多个分句的长句。', kind: 'paragraph' }],
  reviewFocus,
  translationBrief: null,
  precedingSegments: [],
  voiceContext: {},
  contextGraph: null,
});

test('combined review evaluates fidelity and literary expression with source-grounded criteria', () => {
  const result = input('combined');
  assert.match(result.systemPrompt, /<文学编辑判据与操作方法>/);
  assert.match(result.systemPrompt, /主干、从属关系、修饰范围、代词指向/);
  assert.match(result.systemPrompt, /意象链/);
  assert.match(result.systemPrompt, /动词与宾语搭配是否自然/);
  assert.match(result.systemPrompt, /区分无效赘语与有意重复/);
  assert.match(result.systemPrompt, /sourceExcerpt 与 draftExcerpt/);
  assert.match(result.systemPrompt, /没有可核验的问题，保留原译/);
  assert.ok(result.contextChars >= 0);
});

test('accuracy-only review does not receive generic style-editing instructions', () => {
  const prompt = input('accuracy').systemPrompt;
  assert.match(prompt, /<双语准确性审校判据>/);
  assert.match(prompt, /漏译、误译、增译/);
  assert.doesNotMatch(prompt, /<文学编辑判据与操作方法>/);
  assert.doesNotMatch(prompt, /中文文学编辑（Chinese Literary Editing）/);
  assert.doesNotMatch(prompt, /动词与宾语搭配是否自然/);
});

test('voice-only review cannot expand into general Chinese copyediting', () => {
  const prompt = input('style', 'voice').systemPrompt;
  assert.match(prompt, /<人物声音与叙述风格审校判据>/);
  assert.match(prompt, /说话人\/听话人归属/);
  assert.doesNotMatch(prompt, /<文学编辑判据与操作方法>/);
  assert.doesNotMatch(prompt, /中文文学编辑（Chinese Literary Editing）/);
  assert.doesNotMatch(prompt, /翻译腔残留/);
});

test('expression review includes practical literary editing criteria', () => {
  const prompt = input('style', 'expression').systemPrompt;
  assert.match(prompt, /<文学编辑判据与操作方法>/);
  assert.match(prompt, /动词与宾语搭配是否自然/);
  assert.match(prompt, /意象连续性/);
});

test('bilingual review explicitly checks idiom polarity and modifier scope', () => {
  const prompt = input('combined').systemPrompt;
  assert.match(prompt, /not above doing/);
  assert.match(prompt, /不能误读成“不屑于”/);
  assert.match(prompt, /part of A and B/);
  assert.match(prompt, /限定范围/);
  assert.match(prompt, /教会职务、建筑构件/);
});

test('accuracy-only review retains high-risk semantic checks without generic copyediting', () => {
  const prompt = input('accuracy').systemPrompt;
  assert.match(prompt, /not above doing/);
  assert.match(prompt, /part of A and B/);
  assert.doesNotMatch(prompt, /<文学编辑判据与操作方法>/);
});
