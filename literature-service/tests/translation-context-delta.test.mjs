import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateTranslationContextDelta,
  mergeTranslationContextDeltasIntoMemory,
  combineTranslationContextDeltas,
  emptyTranslationContextDelta,
  measureTranslationContextDelta,
} from '../src/documents/translationContextDelta.ts';

test('accepts entity candidates only when the evidence belongs to the current input batch', () => {
  const segments = [
    { id: 'segment-17', text: 'The King shot a murderous glance at Max.' },
    { id: 'segment-18', text: 'Grey looked back at the King.' },
  ];
  const translations = new Map([
    ['segment-17', '国王朝麦克斯投去凶狠的一眼。'],
    ['segment-18', '格雷回望着国王。'],
  ]);
  const result = validateTranslationContextDelta({
    entity_candidates: [{
      local_id: 'king',
      canonical_source: 'The King',
      aliases: ['King'],
      kind: 'character_epithet',
      target_proposal: '国王',
      evidence: [{ segment_id: 'segment-17', quote: 'The King shot a murderous glance at Max.' }],
    }],
    entity_mentions: [
      { segment_id: 'segment-17', source_quote: 'The King', entity_ref: 'king', target_surface: '国王' },
      // 目标表面不在译文里，不可以作为已核实的实体落点保存。
      { segment_id: 'segment-18', source_quote: 'the King', entity_ref: 'king', target_surface: '大王' },
    ],
  }, segments, translations, 'attempt-1:', []);

  assert.equal(result.delta.entityCandidates.length, 1);
  assert.equal(result.delta.entityCandidates[0].localId, 'attempt-1:king');
  assert.equal(result.delta.entityCandidates[0].targetProposal, '国王');
  assert.deepEqual(result.delta.entityCandidates[0].aliases, ['King']);
  assert.equal(result.delta.entityMentions.length, 1);
  assert.equal(result.delta.entityMentions[0].targetSurface, '国王');
  assert.equal(result.diagnostics.rejectedEntityMentions, 1);
});

test('accepts a named species as an organism candidate when its role is source-grounded', () => {
  const source = 'キムネコウヨウジャクという種類の鳥がいます。';
  const result = validateTranslationContextDelta({
    entity_candidates: [{
      local_id: 'baya-weaver',
      canonical_source: 'キムネコウヨウジャク',
      aliases: [],
      kind: 'species',
      target_proposal: '黄胸织雀',
      reason: 'The named bird is the concrete subject of the passage and recurs later in the work.',
      book_specific_meaning: true,
      evidence: [{ segment_id: 'bird-first', quote: source }],
    }],
  }, [{ id: 'bird-first', text: source }], new Map([['bird-first', '有一种鸟叫黄胸织雀。']]));

  assert.equal(result.delta.entityCandidates.length, 1);
  assert.equal(result.delta.entityCandidates[0].kind, 'organism');
  assert.equal(result.delta.entityCandidates[0].canonicalSource, 'キムネコウヨウジャク');
  assert.equal(result.delta.entityCandidates[0].targetProposal, '黄胸织雀');
});

test('generic organism labels are not promoted without repeated book-specific evidence', () => {
  const source = '鳥が庭にいました。';
  const result = validateTranslationContextDelta({
    entity_candidates: [{
      local_id: 'bird',
      canonical_source: '鳥',
      aliases: [],
      kind: 'bird',
      target_proposal: '鸟',
      reason: 'A generic bird is present.',
      book_specific_meaning: true,
      evidence: [{ segment_id: 'bird-generic', quote: source }],
    }],
  }, [{ id: 'bird-generic', text: source }], new Map([['bird-generic', '院子里有一只鸟。']]));

  assert.equal(result.delta.entityCandidates.length, 0);
  assert.equal(result.diagnostics.droppedLowValueEntityCandidates, 1);
});

test('discards context claims whose source quote is missing or from another batch', () => {
  const result = validateTranslationContextDelta({
    entity_candidates: [{
      local_id: 'king',
      canonical_source: 'The King',
      aliases: [],
      kind: 'character',
      target_proposal: '大王',
      evidence: [{ segment_id: 'previous-segment', quote: 'The King shot a murderous glance at Max.' }],
    }],
    open_questions: [{
      question: 'Is Grey talking to the King?',
      evidence: [{ segment_id: 'current', quote: 'this quotation does not exist in the source' }],
    }],
  }, [{ id: 'current', text: 'Grey turned away without speaking.' }], new Map([['current', '格雷转过身，没有说话。']]));

  assert.equal(result.delta.entityCandidates.length, 0);
  assert.equal(result.delta.openQuestions.length, 0);
  assert.equal(result.diagnostics.rejectedEntityCandidates, 1);
  assert.equal(result.diagnostics.rejectedOpenQuestions, 1);
});

test('merging context candidates never replaces a confirmed canonical translation', () => {
  const originalMemory = {
    entities: [{
      source: 'The King', target: '国王', kind: 'character_epithet',
      aliases: ['King'], evidence: 'The King addressed Max.', reviewStatus: 'confirmed',
    }],
    relationships: [],
    openQuestions: [],
  };
  const delta = emptyTranslationContextDelta();
  delta.entityCandidates.push({
    localId: 'later-king',
    canonicalSource: 'The King',
    aliases: ['His Majesty'],
    kind: 'character_epithet',
    targetProposal: '大王',
    evidence: [{ segmentId: 'segment-30', sourceQuote: 'The King addressed Max.' }],
  });

  const merged = mergeTranslationContextDeltasIntoMemory(originalMemory, [delta]);
  assert.equal(merged.memory.entities[0].target, '国王');
  assert.equal(merged.memory.entities[0].reviewStatus, 'confirmed');
  assert.equal(merged.memory.entities[0].aliases.includes('His Majesty'), false);
  assert.equal(merged.summary.entityTargetConflicts, 1);
  assert.ok(merged.memory.openQuestions.some((item) => item.includes('“大王”')));
});

test('source-ordered merging preserves the first candidate and records later conflicting renderings', () => {
  const first = emptyTranslationContextDelta();
  first.entityCandidates.push({
    localId: 'first', canonicalSource: 'The King', aliases: ['King'], kind: 'character_epithet',
    targetProposal: '国王', evidence: [{ segmentId: 'segment-10', sourceQuote: 'The King looked at Max.' }],
  });
  const second = emptyTranslationContextDelta();
  second.entityCandidates.push({
    localId: 'second', canonicalSource: 'The King', aliases: ['The King'], kind: 'character_epithet',
    targetProposal: '大王', evidence: [{ segmentId: 'segment-30', sourceQuote: 'The King addressed Max.' }],
  });

  const merged = mergeTranslationContextDeltasIntoMemory({ entities: [], relationships: [], openQuestions: [] }, [first, second]);
  assert.equal(merged.memory.entities.length, 1);
  assert.equal(merged.memory.entities[0].target, '国王');
  assert.ok(merged.memory.openQuestions.some((item) => item.includes('大王')));
  assert.equal(merged.summary.entityTargetConflicts, 1);
});


test('a dynamic target stays a candidate until actual translated surfaces corroborate it in distinct segments', () => {
  const makeDelta = (segmentId, prefix) => {
    const source = 'The King looked at Max during the rain.';
    const translations = new Map([[segmentId, '国王看着麦克斯。']]);
    return validateTranslationContextDelta({
      entity_candidates: [{
        local_id: 'king',
        canonical_source: 'The King',
        aliases: ['King'],
        kind: 'character_epithet',
        target_proposal: '国王',
        evidence: [{ segment_id: segmentId, quote: source }],
      }],
      entity_mentions: [{
        segment_id: segmentId,
        source_quote: 'The King',
        entity_ref: 'king',
        target_surface: '国王',
      }],
    }, [{ id: segmentId, text: source }], translations, prefix, []);
  };

  const first = makeDelta('segment-a', 'attempt-a:');
  const second = makeDelta('segment-b', 'attempt-b:');
  const single = mergeTranslationContextDeltasIntoMemory({ entities: [] }, [first.delta]);
  assert.equal(single.memory.entities[0].targetConfidence, 'candidate');
  assert.equal(single.memory.entities[0].reviewStatus, 'confirmed',
    'a source-validated entity is default-adopted even while its target confidence remains weak');
  assert.equal(single.memory.entities[0].confirmationSource, 'model-default');
  assert.equal(single.memory.entities[0].targetEvidenceRefs.length, 1);

  const combined = combineTranslationContextDeltas([first.delta, second.delta]);
  const corroborated = mergeTranslationContextDeltasIntoMemory({ entities: [] }, [combined]);
  assert.equal(corroborated.memory.entities[0].targetConfidence, 'corroborated');
  assert.equal(corroborated.memory.entities[0].targetEvidenceRefs.length, 2);
  assert.equal(new Set(corroborated.memory.entities[0].targetEvidenceRefs.map((item) => item.segmentId)).size, 2);
});

test('default-adopts grounded relationships while preserving explicit user rejections', () => {
  const delta = emptyTranslationContextDelta();
  delta.relationshipDeltas.push({
    subjectSource: 'Alice', predicate: 'trusts', objectSource: 'Bob',
    evidence: [{ segmentId: 's-1', sourceQuote: 'Alice trusts Bob.' }],
  });
  const added = mergeTranslationContextDeltasIntoMemory({ entities: [], relationships: [], openQuestions: [] }, [delta]);
  assert.equal(added.memory.relationships[0].reviewStatus, 'confirmed');
  assert.equal(added.memory.relationships[0].confirmationSource, 'model-default');

  const rejected = mergeTranslationContextDeltasIntoMemory({
    entities: [],
    relationships: [{
      subject: 'Alice', predicate: 'trusts', object: 'Bob',
      reviewStatus: 'rejected', confirmationSource: 'user-rejected',
      evidenceRefs: [{ segmentId: 's-old', sourceQuote: 'Alice trusts Bob.' }],
    }],
    openQuestions: [],
  }, [delta]);
  assert.equal(rejected.memory.relationships[0].reviewStatus, 'rejected');
  assert.equal(rejected.memory.relationships[0].confirmationSource, 'user-rejected');
  assert.deepEqual(rejected.memory.relationships[0].evidenceRefs, [
    { segmentId: 's-old', sourceQuote: 'Alice trusts Bob.' },
  ]);
});

test('promotes matching legacy suggestions to model-default without overwriting user decisions', () => {
  const delta = emptyTranslationContextDelta();
  delta.entityCandidates.push({
    localId: 'king', canonicalSource: 'The King', aliases: ['His Majesty'],
    kind: 'person', targetProposal: '国王',
    evidence: [{ segmentId: 's-1', sourceQuote: 'The King addressed Max.' }],
  });
  const merged = mergeTranslationContextDeltasIntoMemory({
    entities: [{
      source: 'The King', target: '国王', kind: 'person', aliases: [],
      reviewStatus: 'suggested', evidenceRefs: [],
    }],
    relationships: [], openQuestions: [],
  }, [delta]);
  assert.equal(merged.memory.entities[0].reviewStatus, 'confirmed');
  assert.equal(merged.memory.entities[0].confirmationSource, 'model-default');
  assert.ok(merged.memory.entities[0].aliases.includes('His Majesty'));

  const rejected = mergeTranslationContextDeltasIntoMemory({
    entities: [{
      source: 'The King', target: '国王', kind: 'person', aliases: [],
      reviewStatus: 'rejected', confirmationSource: 'user-rejected',
    }],
    relationships: [], openQuestions: [],
  }, [delta]);
  assert.equal(rejected.memory.entities[0].reviewStatus, 'rejected');
  assert.equal(rejected.memory.entities[0].confirmationSource, 'user-rejected');
});

test('filters common terms from canonical memory while preserving normal translations', () => {
  const result = validateTranslationContextDelta({
    entity_candidates: [{
      local_id: 'god', canonical_source: 'God', aliases: [], kind: 'concept',
      target_proposal: '上帝', evidence: [{ segment_id: 'god-1', quote: 'God spoke to him.' }],
    }],
  }, [{ id: 'god-1', text: 'God spoke to him.' }], new Map([['god-1', '上帝对他说话。']]));
  assert.equal(result.delta.entityCandidates.length, 0);
  assert.equal(result.diagnostics.droppedLowValueEntityCandidates, 1);
});

test('splits compound source and target lists only when every pair has evidence', () => {
  const result = validateTranslationContextDelta({
    entity_candidates: [{
      local_id: 'clans', canonical_source: 'North Clan / South Clan', aliases: [], kind: 'organization',
      target_proposal: '北氏族／南氏族',
      evidence: [{ segment_id: 'clan-1', quote: 'North Clan / South Clan met at dawn.' }],
    }],
  }, [{ id: 'clan-1', text: 'North Clan / South Clan met at dawn.' }],
  new Map([['clan-1', '北氏族与南氏族在黎明时相遇。']]), 'test:');
  assert.deepEqual(result.delta.entityCandidates.map((item) => [item.canonicalSource, item.targetProposal]), [
    ['North Clan', '北氏族'], ['South Clan', '南氏族'],
  ]);
  assert.equal(result.diagnostics.acceptedEntityCandidates, 2);
});

test('rejects a compound target for one source name and suspicious mixed-script name targets', () => {
  const segments = [
    { id: 'sire-1', text: 'Sire addressed the crew.' },
    { id: 'achiko-1', text: 'Achiko entered the room.' },
  ];
  const result = validateTranslationContextDelta({
    entity_candidates: [
      { local_id: 'sire', canonical_source: 'Sire', aliases: [], kind: 'title',
        target_proposal: '船长（敬称）／大人', evidence: [{ segment_id: 'sire-1', quote: 'Sire addressed the crew.' }] },
      { local_id: 'achiko', canonical_source: 'Achiko', aliases: [], kind: 'person',
        target_proposal: 'achi子', evidence: [{ segment_id: 'achiko-1', quote: 'Achiko entered the room.' }] },
    ],
  }, segments, new Map([['sire-1', '船长（敬称）／大人对船员说话。'], ['achiko-1', 'achi子走进房间。']]));
  assert.equal(result.delta.entityCandidates.length, 0);
  assert.equal(result.diagnostics.rejectedCompoundEntityCandidates, 1,
    'a slash-separated target is rejected as a compound mapping before target-shape validation');
  assert.equal(result.diagnostics.rejectedTargetQualityCandidates, 1,
    'the mixed-script personal name is rejected by target-shape validation');
});

test('durable deletion tombstones suppress later entity and relationship deltas after projection removal', () => {
  const delta = emptyTranslationContextDelta();
  delta.entityCandidates.push({
    localId: 'king', canonicalSource: 'The King', aliases: ['His Majesty'],
    kind: 'person', targetProposal: '国王',
    evidence: [{ segmentId: 's-2', sourceQuote: 'The King returned.' }],
  });
  delta.relationshipDeltas.push({
    subjectSource: 'Alice', predicate: 'trusts', objectSource: 'Bob',
    evidence: [{ segmentId: 's-3', sourceQuote: 'Alice trusts Bob.' }],
  });
  const memory = {
    entities: [],
    relationships: [],
    openQuestions: [],
    rejectedItems: [
      { type: 'entity', source: 'The King', kind: 'person', aliases: ['His Majesty'] },
      { type: 'relationship', subject: 'Alice', predicate: 'trusts', object: 'Bob' },
    ],
  };
  const merged = mergeTranslationContextDeltasIntoMemory(memory, [delta]);
  assert.deepEqual(merged.memory.entities, [],
    'a deleted entity must not be recreated merely because its visible memory row was removed');
  assert.deepEqual(merged.memory.relationships, [],
    'a deleted relationship must remain suppressed even when no graph edge existed to reject');
  assert.equal(merged.memory.rejectedItems.length, 2);
  assert.equal(merged.changed, false);
});

test('context delta size metrics report total UTF-8 bytes and per-field character costs', () => {
  const delta = emptyTranslationContextDelta();
  delta.entityCandidates.push({
    localId: 'entity-1',
    canonicalSource: 'Tennent',
    aliases: ['Mr Tennent'],
    kind: 'person',
    targetProposal: '坦嫩特',
    evidence: [{ segmentId: 's1', sourceQuote: 'Tennent entered the room.' }],
  });
  delta.relationshipDeltas.push({
    subjectSource: 'Tennent',
    predicate: 'trusts',
    objectSource: 'Morgan',
    evidence: [{ segmentId: 's2', sourceQuote: 'Tennent trusted Morgan.' }],
  });
  const measured = measureTranslationContextDelta(delta);
  assert.equal(measured.serializedChars, JSON.stringify(delta).length);
  assert.equal(measured.serializedBytes, Buffer.byteLength(JSON.stringify(delta), 'utf8'));
  assert.equal(measured.fieldChars.entityCandidates, JSON.stringify(delta.entityCandidates).length);
  assert.equal(measured.fieldChars.relationshipDeltas, JSON.stringify(delta.relationshipDeltas).length);
  assert.equal(measured.fieldChars.entityMentions, 2, 'empty array serialization is still measured');
});
