import test from 'node:test';
import assert from 'node:assert/strict';

import { buildUserPrompt } from '../src/documents/translationAgent.ts';
import {
  buildCanonicalTermProtections,
  buildCanonicalMarkerReminder,
  canonicalMarkerCountsMatch,
  describeCanonicalMarkerMismatch,
  maskCanonicalTermText,
  restoreCanonicalTermMarkers,
} from '../src/documents/canonicalTermProtection.ts';

const items = [{
  id: 's1',
  text: 'Yabu lay in the hot bath. Later, Yabu stirred.',
}];

const conflictingMappings = {
  nameMappings: [
    { source: 'Yabu', target: '矢部', aliases: [], kind: 'person', sourceStatus: 'confirmed' },
    { source: 'Yabu', target: '薮', aliases: [], kind: 'person', sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed' },
  ],
};

function markerOnly(protections, count) {
  return Array.from({ length: count }, () => protections[0].marker).join('');
}

test('confirmed LiteraryMemory target wins over a stale Context Graph target', () => {
  const protections = buildCanonicalTermProtections(items, conflictingMappings);

  assert.equal(protections.length, 1);
  assert.equal(protections[0].sourceForm, 'Yabu');
  assert.equal(protections[0].target, '薮');

  const masked = maskCanonicalTermText(items[0].text, protections);
  assert.equal(masked.split('__VSA_TERM_000__').length - 1, 2);
  assert.equal(canonicalMarkerCountsMatch(masked, masked, protections), true);
  assert.equal(
    canonicalMarkerCountsMatch(masked, items[0].text, protections),
    true,
    'Chinese may naturally omit repeated names instead of mechanically repeating them',
  );
  assert.equal(
    canonicalMarkerCountsMatch(masked, markerOnly(protections, 3), protections),
    false,
    'the model must not duplicate protected canonical names beyond source occurrences',
  );
  assert.equal(
    restoreCanonicalTermMarkers(masked, protections),
    '薮 lay in the hot bath. Later, 薮 stirred.',
  );
});

test('model-facing JSON masks the canonical name using the same TranslationBrief mapping', () => {
  const context = {
    project: { title: 'Test novel', format: 'epub' },
    run: { sourceLang: 'en', targetLang: 'zh', translationMode: 'literary' },
    prompt: { config: {} },
  };
  const brief = {
    contextGraph: { nameMappings: [
      { source: 'Yabu', target: '薮', aliases: [], kind: 'person', sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed' },
    ] },
    precedingSegments: [],
    glossary: { document_terms: [] },
    contextHash: 'test',
  };

  const prompt = buildUserPrompt('{{CONTENT}}', items, context, [], brief.contextGraph, brief);
  const payload = JSON.parse(prompt);

  assert.match(payload.segments[0].text, /__VSA_TERM_000__/);
  assert.equal(payload.segments[0].text.includes('Yabu'), false);
  assert.equal(payload.contextGraph.nameMappings[0].target, '薮');

  const protections = buildCanonicalTermProtections(items, brief.contextGraph);
  assert.equal(
    restoreCanonicalTermMarkers(payload.segments[0].text, protections),
    '薮 lay in the hot bath. Later, 薮 stirred.',
  );
});

test('equally authoritative conflicting targets remain unprotected for explicit diagnosis', () => {
  const graph = {
    nameMappings: [
      { source: 'Yabu', target: '薮', aliases: [], sourceStatus: 'confirmed-memory' },
      { source: 'Yabu', target: '矢部', aliases: [], sourceStatus: 'confirmed-memory' },
    ],
  };

  assert.deepEqual(buildCanonicalTermProtections(items, graph), []);
});

test('canonical markers allow natural omission but reject invented duplicate occurrences', () => {
  const protections = buildCanonicalTermProtections(items, conflictingMappings);
  const marker = protections[0].marker;
  const masked = maskCanonicalTermText(items[0].text, protections);
  assert.equal(canonicalMarkerCountsMatch(masked, masked, protections), true);
  assert.deepEqual(describeCanonicalMarkerMismatch(masked, masked, protections), []);

  // 中文可自然省略重复人名；保留一个或全部省略都不触发无意义重试。
  assert.deepEqual(describeCanonicalMarkerMismatch(masked, marker + ' lay in the hot bath. Later, he stirred.', protections), []);
  assert.deepEqual(describeCanonicalMarkerMismatch(masked, 'He lay in the hot bath. Later, he stirred.', protections), []);

  // 额外复制标记意味着凭空重复名称，仍然拒绝。
  const duplicated = describeCanonicalMarkerMismatch(masked, marker + ' lay. ' + marker + ' stirred. ' + marker, protections);
  assert.equal(duplicated.length, 1);
  assert.equal(duplicated[0].expected, 2);
  assert.equal(duplicated[0].actual, 3);
  assert.equal(duplicated[0].sourceForm, 'Yabu');
});

test('marker reminder identifies protected names without requiring mechanical repetition', () => {
  const protections = buildCanonicalTermProtections(items, conflictingMappings);
  const masked = [maskCanonicalTermText(items[0].text, protections)];

  const reminder = buildCanonicalMarkerReminder(masked, protections);
  assert.match(reminder, /规范译名提示/);
  assert.ok(reminder.includes(protections[0].marker + '×2'), '提示中给出源文出现次数供模型理解名称映射范围');
  assert.match(reminder, /可以省略重复人名/);

  // 没有保护项、或本批压根没出现标记时不加噪音
  assert.equal(buildCanonicalMarkerReminder(masked, []), '');
  assert.equal(buildCanonicalMarkerReminder(['没有标记的文本'], protections), '');
});


test('candidate name proposals remain fail-closed and are not protected as canonical mappings', () => {
  const candidateGraph = {
    nameMappings: [
      { source: 'Yabu', target: '薮', aliases: [], kind: 'person', sourceStatus: 'candidate', confirmationSource: 'model-default' },
    ],
  };
  assert.deepEqual(buildCanonicalTermProtections(items, candidateGraph), []);
});

test('run-canonical decisions are protected within the run without becoming user-confirmed memory', () => {
  const runGraph = {
    nameMappings: [
      { source: 'Yabu', target: '薮', aliases: [], kind: 'person', sourceStatus: 'run-canonical', confirmationSource: 'model-default' },
    ],
  };
  const protections = buildCanonicalTermProtections(items, runGraph);
  assert.equal(protections.length, 1);
  assert.equal(protections[0].sourceForm, 'Yabu');
  assert.equal(protections[0].target, '薮');
});


test('user-modified memory decisions retain the same authority as explicit user confirmation', () => {
  const graph = {
    nameMappings: [
      { source: 'Yabu', target: '矢部', aliases: [], kind: 'person', sourceStatus: 'confirmed-memory', confirmationSource: 'user-modified' },
    ],
  };
  const protections = buildCanonicalTermProtections(items, graph);
  assert.equal(protections.length, 1);
  assert.equal(protections[0].target, '矢部');
});


test('restoring canonical names removes model-added spaces only at Chinese text boundaries', () => {
  const protections = buildCanonicalTermProtections(items, conflictingMappings);
  const marker = protections[0].marker;

  assert.equal(
    restoreCanonicalTermMarkers(`“${marker} 确认道，${marker}\t感到心跳加快。”`, protections),
    '“薮确认道，薮感到心跳加快。”',
  );
  assert.equal(
    restoreCanonicalTermMarkers(`达米埃塔 ${marker} 和黎波里`, protections),
    '达米埃塔薮和黎波里',
  );
  assert.equal(
    restoreCanonicalTermMarkers(`中文 ${marker} with AI`, protections),
    '中文薮 with AI',
    'remove the Chinese-to-name gap but preserve the name-to-English gap',
  );
  assert.equal(
    restoreCanonicalTermMarkers(`the ${marker} is here`, protections),
    'the 薮 is here',
    'preserve spaces in English and mixed-language text',
  );
  assert.equal(
    restoreCanonicalTermMarkers(`中文\n${marker}\n中文`, protections),
    '中文\n薮\n中文',
    'preserve line breaks',
  );
  assert.equal(
    restoreCanonicalTermMarkers(`${marker} ${marker}`, protections),
    '薮薮',
    'remove spaces between two adjacent protected Chinese names',
  );
  assert.equal(
    restoreCanonicalTermMarkers(`${marker} confirmed`, protections, 'source'),
    'Yabu confirmed',
    'source-mode restoration must retain English spacing',
  );
});
