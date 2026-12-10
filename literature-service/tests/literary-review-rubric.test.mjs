import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLiteraryReviewPrompt } from '../src/literaryPrompts.ts';

test('literary review prompt evaluates prose through concrete, source-grounded criteria', () => {
  const result = buildLiteraryReviewPrompt({
    body: { target: 'zh', chapterTitle: 'Regression passage' },
    segments: [{ id: 's1', source: 'A long sentence with several clauses.', draft: '一条带有多个分句的长句。', kind: 'paragraph' }],
    reviewFocus: 'combined',
    translationBrief: null,
    precedingSegments: [],
    voiceContext: {},
    contextGraph: null,
  });

  assert.match(result.systemPrompt, /<文学编辑判据与操作方法>/);
  assert.match(result.systemPrompt, /主干、从属关系、修饰范围、代词指向/);
  assert.match(result.systemPrompt, /意象链/);
  assert.match(result.systemPrompt, /动词与宾语是否自然搭配/);
  assert.match(result.systemPrompt, /区分无效赘语与有意重复/);
  assert.match(result.systemPrompt, /sourceExcerpt 与 draftExcerpt/);
  assert.match(result.systemPrompt, /没有可核验的问题，保留原译/);
  assert.ok(result.contextChars >= 0);
});
