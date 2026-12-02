#!/usr/bin/env node
/**
 * Read-only audit for the legacy literary-analysis endpoint.
 * Reads request_history metadata only; never reads request_json or response_text.
 */
import { pathToFileURL } from 'node:url';
import { initDatabase } from '../src/db.ts';
import { MAX_HISTORY_ROWS } from '../src/config.ts';

export const LEGACY_ENDPOINT = '/api/translate/document/literary/analyze';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (!value.startsWith('--')) continue;
    const split = value.indexOf('=');
    if (split > 0) args[value.slice(2, split)] = value.slice(split + 1);
    else args[value.slice(2)] = argv[++i];
  }
  return args;
}
function increment(target, key) { target[key] = (target[key] || 0) + 1; }

export function summarizeLegacyEndpointHistory(rows, totalRetainedRows, retentionLimit, since = null, retentionWindow = {}) {
  const calls = Array.isArray(rows) ? rows : [];
  const byStatus = {};
  const byProviderModel = {};
  const byDay = {};
  for (const row of calls) {
    increment(byStatus, String(row.status || 'unknown'));
    increment(byProviderModel, String(row.provider || 'unknown') + '/' + String(row.model || '<runtime-default>'));
    increment(byDay, String(row.created_at || '').slice(0, 10) || 'unknown');
  }
  const dates = calls.map((row) => String(row.created_at || '')).filter(Boolean).sort();
  const limit = Number.isInteger(retentionLimit) && retentionLimit > 0 ? retentionLimit : null;
  const retained = Number(totalRetainedRows || 0);
  const atLimit = Boolean(limit && retained >= limit);
  return {
    endpoint: 'POST ' + LEGACY_ENDPOINT,
    filter: { since },
    retainedHistory: {
      rowCount: retained, retentionLimit: limit, atRetentionLimit: atLimit,
      firstRetainedAt: retentionWindow.firstRetainedAt || null, lastRetainedAt: retentionWindow.lastRetainedAt || null,
    },
    matchingCalls: {
      count: calls.length,
      firstCallAt: dates[0] || null,
      lastCallAt: dates[dates.length - 1] || null,
      byStatus, byProviderModel, byDay,
      latestCalls: [...calls]
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
        .slice(0, 10)
        .map((row) => ({
          createdAt: row.created_at, status: row.status || 'unknown',
          provider: row.provider || 'unknown', model: row.model || '',
          durationMs: Number(row.duration_ms || 0),
          inputChars: Number(row.input_chars || 0), outputChars: Number(row.output_chars || 0),
        })),
    },
    interpretation: calls.length
      ? 'Calls exist in retained local history. This does not identify the extension version; review rollout/support window before removing the endpoint.'
      : atLimit
        ? 'No calls are present in the retained window, but request_history is at its row limit; older calls may have been evicted. This is not evidence of zero historical use.'
        : 'No calls are present in currently retained request_history rows. This is local-instance evidence only and does not establish usage across other installations or older backups.',
    limitations: [
      'request_history is local to one Local Agent installation; there is no central fleet telemetry.',
      'The table retains at most LOCAL_AGENT_MAX_HISTORY rows (default 500); older records are deleted.',
      'The current schema does not record extension version or a reliable client identifier.',
      'Only request metadata is read; request_json and response_text are never inspected.',
    ],
  };
}

export function auditLegacyEndpoint(database, options = {}) {
  const since = options.since || null;
  if (since && !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/u.test(since)) {
    throw new Error('--since must be YYYY-MM-DD or an ISO-8601 timestamp.');
  }
  const totalRow = database.prepare(
    'SELECT COUNT(*) AS count, MIN(created_at) AS first_retained_at, MAX(created_at) AS last_retained_at FROM request_history'
  ).get();
  const rows = database.prepare(
    'SELECT created_at, status, provider, model, duration_ms, input_chars, output_chars ' +
    'FROM request_history WHERE endpoint = ? AND (? IS NULL OR created_at >= ?) ORDER BY created_at ASC'
  ).all(LEGACY_ENDPOINT, since, since);
  return summarizeLegacyEndpointHistory(rows, Number(totalRow?.count || 0), MAX_HISTORY_ROWS, since, {
    firstRetainedAt: totalRow?.first_retained_at || null,
    lastRetainedAt: totalRow?.last_retained_at || null,
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = auditLegacyEndpoint(initDatabase(), { since: args.since || null });
  const output = JSON.stringify({ generatedAt: new Date().toISOString(), ...report }, null, 2) + '\n';
  if (args.output) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(args.output, output, 'utf8');
    process.stdout.write('Wrote legacy literary endpoint usage audit to ' + args.output + '\n');
  } else process.stdout.write(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}
