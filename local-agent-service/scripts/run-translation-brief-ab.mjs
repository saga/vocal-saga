#!/usr/bin/env node
/**
 * Build a blinded, matched TranslationBrief before/after comparison from two
 * real literary Runs over the same immutable project source revision.
 *
 * This script never invokes a model. It validates Run comparability, exports
 * candidate translations into a reviewer-only packet, and keeps the mapping
 * and token/Brief metrics in separate files.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDocumentProjectStore } from '../src/documents/projectStore.ts';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const split = item.indexOf('=');
    if (split > 0) args[item.slice(2, split)] = item.slice(split + 1);
    else args[item.slice(2)] = argv[++index];
  }
  return args;
}

function seededBit(seed) {
  let value = 2166136261;
  for (const char of String(seed || 'translationbrief-ab')) {
    value ^= char.charCodeAt(0);
    value = Math.imul(value, 16777619);
  }
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  return (value >>> 0) & 1;
}

export function buildMatchedBlindPacket(beforeRows, afterRows, seed = 'translationbrief-ab') {
  const before = new Map(beforeRows.map((row) => [row.id, row]));
  const after = new Map(afterRows.map((row) => [row.id, row]));
  const ids = Array.from(before.keys()).sort((a, b) => a.localeCompare(b));
  if (!ids.length || ids.length !== after.size || ids.some((id) => !after.has(id))) {
    throw new Error('Before/after candidate segment IDs do not match exactly.');
  }
  const swap = seededBit(seed) === 1;
  const items = ids.map((id) => {
    const first = before.get(id);
    const second = after.get(id);
    if (first.source !== second.source || first.sourceHash !== second.sourceHash) {
      throw new Error('Source text/hash mismatch for segment ' + id + '.');
    }
    if (!first.translation || !second.translation) {
      throw new Error('Both runs must have a candidate translation for segment ' + id + '.');
    }
    return {
      id,
      chapter: first.contextPath || '',
      kind: first.kind || 'paragraph',
      source: first.source,
      candidateA: swap ? second.translation : first.translation,
      candidateB: swap ? first.translation : second.translation,
    };
  });
  return {
    packet: {
      version: 1,
      title: 'TranslationBrief blind A/B',
      instructions: [
        'Do not try to identify which candidate is before or after.',
        'Score each candidate independently before selecting a preference.',
        'A more heavily edited translation is not automatically better.',
        'Keep the source visible while judging omissions, additions, point of view, negation and reference.',
      ].join(' '),
      rubric: {
        fidelity: '0-5: source meaning, detail, negation, reference, point of view and tone are preserved.',
        chineseNaturalness: '0-5: idiomatic, clear Chinese without mechanical translation patterns.',
        narrativeVoice: '0-5: narrative distance, register and authorial voice remain coherent.',
        characterVoice: '0-5: dialogue voices remain distinct without invented mannerisms.',
        literaryRhythm: '0-5: sentence rhythm, repetition, pauses, irony and intentional ambiguity are respected.',
        overEditing: '0-5: 5 means no unnecessary rewriting or explanatory additions.',
      },
      scale: '0 = serious failure; 3 = acceptable with visible issues; 5 = strong and publication-ready.',
      items,
    },
    mapping: {
      seed: String(seed),
      candidateA: swap ? 'after' : 'before',
      candidateB: swap ? 'before' : 'after',
    },
  };
}

export function summarizeBriefRun(run, events, briefs, rows) {
  const promptEvents = events.filter((event) => event.type === 'batch.prompt.ready' && event.payload?.stage === 'translate');
  const usageEvents = events.filter((event) => event.type === 'model.usage' && event.payload?.stage === 'translate');
  const usage = usageEvents.reduce((sum, event) => {
    const payload = event.payload || {};
    sum.calls++;
    sum.inputTokens += Number(payload.totalInputTokens ?? payload.inputTokens ?? 0);
    sum.outputTokens += Number(payload.outputTokens || 0);
    sum.cacheReadTokens += Number(payload.cacheReadTokens || 0);
    sum.cacheCreationTokens += Number(payload.cacheCreationTokens || 0);
    sum.totalTokens += Number(payload.totalTokens || 0);
    return sum;
  }, { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0 });
  const briefChars = briefs.reduce((sum, brief) => sum + Number(brief.contextChars || 0), 0);
  const sourceChars = rows.reduce((sum, row) => sum + row.source.length, 0);
  const translationChars = rows.reduce((sum, row) => sum + row.translation.length, 0);
  return {
    runId: run.runId,
    status: run.status,
    provider: run.provider,
    model: run.model,
    sourceRevisionId: run.sourceRevisionId,
    promptRevisionId: run.promptRevisionId,
    literaryMemoryRevisionId: run.literaryMemoryRevisionId || null,
    segmentCount: rows.length,
    translatedCount: rows.filter((row) => row.translation).length,
    sourceChars,
    translationChars,
    brief: {
      batchCount: briefs.length,
      totalContextChars: briefChars,
      meanContextChars: briefs.length ? Number((briefChars / briefs.length).toFixed(1)) : 0,
      policyVersions: Array.from(new Set(promptEvents.map((event) => event.payload?.translationBriefPolicyVersion).filter(Boolean))),
      contextGraphHashes: Array.from(new Set(briefs.map((brief) => brief.contextHash).filter(Boolean))),
    },
    prompt: {
      batchCount: promptEvents.length,
      systemPromptChars: promptEvents.reduce((sum, event) => sum + Number(event.payload?.systemPromptChars || 0), 0),
      userPromptChars: promptEvents.reduce((sum, event) => sum + Number(event.payload?.userPromptChars || 0), 0),
      translationBriefChars: promptEvents.reduce((sum, event) => sum + Number(event.payload?.translationBriefChars || 0), 0),
    },
    usage,
  };
}

function csvCell(value) {
  return '"' + String(value ?? '').replace(/"/gu, '""') + '"';
}

function buildReviewerCsv(items, reviewerId) {
  const columns = [
    'reviewer_id', 'segment_id',
    'A_fidelity', 'B_fidelity',
    'A_chinese_naturalness', 'B_chinese_naturalness',
    'A_narrative_voice', 'B_narrative_voice',
    'A_character_voice', 'B_character_voice',
    'A_literary_rhythm', 'B_literary_rhythm',
    'A_over_editing', 'B_over_editing',
    'preference', 'critical_fidelity_error_A', 'critical_fidelity_error_B', 'notes',
  ];
  return [
    columns.join(','),
    ...items.map((item) => [reviewerId, item.id, ...columns.slice(2).map(() => '')].map(csvCell).join(',')),
  ].join('\n') + '\n';
}

function loadRunRows(store, projectId, run) {
  const db = store.openProjectDb(projectId);
  const rows = db.prepare(
    'SELECT ss.segment_id, ss.ordinal, ss.text, ss.kind, ss.context_path, ss.source_hash, ' +
    'rs.status, r.translation_text AS candidate_translation ' +
    'FROM run_segments rs ' +
    'JOIN translation_runs tr ON tr.run_id = rs.run_id ' +
    'JOIN source_segments ss ON ss.source_revision_id = tr.source_revision_id AND ss.segment_id = rs.segment_id ' +
    'LEFT JOIN translation_results r ON r.result_id = rs.candidate_result_id ' +
    'WHERE rs.run_id = ? ORDER BY ss.ordinal'
  ).all(run.runId);
  return rows.map((row) => ({
    id: row.segment_id,
    ordinal: Number(row.ordinal),
    source: String(row.text || ''),
    sourceHash: String(row.source_hash || ''),
    kind: row.kind || 'paragraph',
    contextPath: row.context_path || '',
    translation: typeof row.candidate_translation === 'string' ? row.candidate_translation : '',
    status: row.status,
  }));
}

export function validateComparableRuns(beforeRun, afterRun, beforeRows, afterRows) {
  if (beforeRun.translationMode !== 'literary' || afterRun.translationMode !== 'literary') {
    throw new Error('Both comparison Runs must use literary translation mode.');
  }
  if (beforeRun.sourceRevisionId !== afterRun.sourceRevisionId) {
    throw new Error('The two Runs must use the same immutable sourceRevisionId.');
  }
  if (beforeRun.sourceLang !== afterRun.sourceLang || beforeRun.targetLang !== afterRun.targetLang) {
    throw new Error('Source/target languages differ between the two Runs.');
  }
  if (beforeRun.provider !== afterRun.provider || beforeRun.model !== afterRun.model) {
    throw new Error('Provider and model must be identical to isolate the TranslationBrief change.');
  }
  if (beforeRun.promptRevisionId !== afterRun.promptRevisionId) {
    throw new Error('Prompt revisions must be identical to isolate the TranslationBrief change.');
  }
  if ((beforeRun.literaryMemoryRevisionId || null) !== (afterRun.literaryMemoryRevisionId || null)) {
    throw new Error('LiteraryMemory revisions must be identical to isolate the TranslationBrief change.');
  }
  if (Boolean(beforeRun.reviewEnabled) !== Boolean(afterRun.reviewEnabled)) {
    throw new Error('Review settings must be identical between Runs.');
  }
  const beforeIds = beforeRows.map((row) => row.id).sort();
  const afterIds = afterRows.map((row) => row.id).sort();
  if (JSON.stringify(beforeIds) !== JSON.stringify(afterIds)) {
    throw new Error('The two Runs must cover exactly the same source segment IDs.');
  }
  const beforeMissing = beforeRows.filter((row) => !row.translation);
  const afterMissing = afterRows.filter((row) => !row.translation);
  if (beforeMissing.length || afterMissing.length) {
    throw new Error('Both Runs must have complete candidate translations; missing before=' +
      beforeMissing.length + ', after=' + afterMissing.length + '.');
  }
  return { matchedSegmentCount: beforeIds.length };
}

export function validateComparableBriefSnapshots(beforeBriefs, afterBriefs) {
  if (!Array.isArray(beforeBriefs) || !Array.isArray(afterBriefs) || !beforeBriefs.length || !afterBriefs.length) {
    throw new Error('Both Runs must contain persisted TranslationBrief snapshots.');
  }
  const sortBriefs = (items) => [...items].sort((a, b) => Number(a.batchIndex) - Number(b.batchIndex));
  const before = sortBriefs(beforeBriefs);
  const after = sortBriefs(afterBriefs);
  if (before.length !== after.length) throw new Error('TranslationBrief batch counts must match exactly.');
  for (let index = 0; index < before.length; index++) {
    if (Number(before[index].batchIndex) !== Number(after[index].batchIndex) ||
      JSON.stringify(before[index].sourceSegmentIds || []) !== JSON.stringify(after[index].sourceSegmentIds || [])) {
      throw new Error('TranslationBrief batch membership must be identical between Runs.');
    }
  }
  const beforeHashes = before.map((brief) => brief.contextHash || null);
  const afterHashes = after.map((brief) => brief.contextHash || null);
  if (JSON.stringify(beforeHashes) === JSON.stringify(afterHashes)) {
    throw new Error('TranslationBrief fingerprints are identical; the two Runs do not isolate a Brief change.');
  }
  return { batchCount: before.length, changedBatchCount: beforeHashes.filter((hash, index) => hash !== afterHashes[index]).length };
}

export async function createTranslationBriefBlindEvaluation(store, options = {}) {
  const projectId = options.projectId;
  const beforeRun = store.getRun(projectId, options.beforeRunId);
  const afterRun = store.getRun(projectId, options.afterRunId);
  const beforeRows = loadRunRows(store, projectId, beforeRun);
  const afterRows = loadRunRows(store, projectId, afterRun);
  const comparison = validateComparableRuns(beforeRun, afterRun, beforeRows, afterRows);
  const beforeEvents = store.getEvents(projectId, beforeRun.runId, 0, 5000, true);
  const afterEvents = store.getEvents(projectId, afterRun.runId, 0, 5000, true);
  const beforeBriefs = store.listTranslationBriefSnapshots(projectId, beforeRun.runId, false);
  const afterBriefs = store.listTranslationBriefSnapshots(projectId, afterRun.runId, false);
  const briefComparison = validateComparableBriefSnapshots(beforeBriefs, afterBriefs);
  const seed = options.seed || 'translationbrief-ab';
  const blind = buildMatchedBlindPacket(beforeRows, afterRows, seed);
  const metrics = {
    createdAt: new Date().toISOString(),
    projectId,
    matchedSegmentCount: comparison.matchedSegmentCount,
    briefComparison,
    sourceRevisionId: beforeRun.sourceRevisionId,
    before: summarizeBriefRun(beforeRun, beforeEvents, beforeBriefs, beforeRows),
    after: summarizeBriefRun(afterRun, afterEvents, afterBriefs, afterRows),
    difference: {
      briefContextChars: summarizeBriefRun(afterRun, afterEvents, afterBriefs, afterRows).brief.totalContextChars -
        summarizeBriefRun(beforeRun, beforeEvents, beforeBriefs, beforeRows).brief.totalContextChars,
      promptChars: (
        summarizeBriefRun(afterRun, afterEvents, afterBriefs, afterRows).prompt.systemPromptChars +
        summarizeBriefRun(afterRun, afterEvents, afterBriefs, afterRows).prompt.userPromptChars
      ) - (
        summarizeBriefRun(beforeRun, beforeEvents, beforeBriefs, beforeRows).prompt.systemPromptChars +
        summarizeBriefRun(beforeRun, beforeEvents, beforeBriefs, beforeRows).prompt.userPromptChars
      ),
      inputTokens: summarizeBriefRun(afterRun, afterEvents, afterBriefs, afterRows).usage.inputTokens -
        summarizeBriefRun(beforeRun, beforeEvents, beforeBriefs, beforeRows).usage.inputTokens,
      outputTokens: summarizeBriefRun(afterRun, afterEvents, afterBriefs, afterRows).usage.outputTokens -
        summarizeBriefRun(beforeRun, beforeEvents, beforeBriefs, beforeRows).usage.outputTokens,
    },
  };
  return {
    packet: blind.packet,
    privateMapping: {
      createdAt: new Date().toISOString(),
      projectId,
      beforeRunId: beforeRun.runId,
      afterRunId: afterRun.runId,
      ...blind.mapping,
    },
    metrics,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args['project-id'] || !args['before-run'] || !args['after-run']) {
    throw new Error('Usage: npm run benchmark:translation-brief-ab -- --project-id <id> --before-run <runId> --after-run <runId> [--seed <value>] [--output-dir <dir>]');
  }
  if (args['before-run'] === args['after-run']) throw new Error('before-run and after-run must be different.');
  const outputDir = path.resolve(args['output-dir'] || 'benchmarks/results/translation-brief-ab');
  const store = getDocumentProjectStore();
  const evaluation = await createTranslationBriefBlindEvaluation(store, {
    projectId: args['project-id'],
    beforeRunId: args['before-run'],
    afterRunId: args['after-run'],
    seed: args.seed || 'translationbrief-ab',
  });
  await mkdir(outputDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(outputDir, 'blind-review-packet.json'), JSON.stringify(evaluation.packet, null, 2) + '\n', 'utf8'),
    writeFile(path.join(outputDir, 'blind-mapping.private.json'), JSON.stringify(evaluation.privateMapping, null, 2) + '\n', 'utf8'),
    writeFile(path.join(outputDir, 'brief-ab-metrics.json'), JSON.stringify(evaluation.metrics, null, 2) + '\n', 'utf8'),
    writeFile(path.join(outputDir, 'reviewer-1.csv'), buildReviewerCsv(evaluation.packet.items, 'reviewer-1'), 'utf8'),
    writeFile(path.join(outputDir, 'reviewer-2.csv'), buildReviewerCsv(evaluation.packet.items, 'reviewer-2'), 'utf8'),
  ]);
  process.stdout.write(JSON.stringify({
    prepared: true,
    matchedSegmentCount: evaluation.packet.items.length,
    outputDir,
    files: ['blind-review-packet.json', 'blind-mapping.private.json', 'brief-ab-metrics.json', 'reviewer-1.csv', 'reviewer-2.csv'],
    difference: evaluation.metrics.difference,
    warning: 'Keep blind-mapping.private.json away from reviewers. The blind packet is ready; human scores are not collected by this command.',
  }, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}
