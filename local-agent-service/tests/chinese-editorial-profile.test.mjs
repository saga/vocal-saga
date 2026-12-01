import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const { shouldDeferIncrementalProfileRefresh, profileRefreshSkipReason } = await import('../src/documents/chineseEditorialProfile.ts');

function profileStore(profile) {
  const events = [];
  return {
    events,
    getCurrentLiteraryMemory() { return { memory: { chineseEditorialProfile: profile } }; },
    appendEvent(_projectId, _runId, type, payload) { events.push({ type, payload }); },
  };
}

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const baseProfile = {
  status: 'confirmed',
  confirmationSource: 'model-default',
  sourceRevisionId: 'source-r1',
  sampleFingerprint: 'previous-profile-fingerprint',
  acceptedSegmentCount: 10,
  sampleSegmentFingerprints: [
    { segmentId: 's1', fingerprint: hash('unchanged one') },
    { segmentId: 's2', fingerprint: hash('unchanged two') },
  ],
};

test('defer a small increment of newly accepted Chinese samples', () => {
  const store = profileStore(baseProfile);
  const deferred = shouldDeferIncrementalProfileRefresh(
    store, 'project-1', 'run-2', 'source-r1',
    [
      { segmentId: 's1', targetText: 'unchanged one' },
      { segmentId: 's2', targetText: 'unchanged two' },
      { segmentId: 's3', targetText: 'new sample' },
    ],
    11,
  );
  assert.equal(deferred, true);
  assert.equal(store.events.length, 1);
  assert.equal(store.events[0].type, 'chinese-editorial-profile.update.deferred');
  assert.equal(store.events[0].payload.acceptedDelta, 1);
  assert.equal(store.events[0].payload.threshold, 8);
});

test('refresh immediately when an existing accepted translation changes', () => {
  const store = profileStore(baseProfile);
  const deferred = shouldDeferIncrementalProfileRefresh(
    store, 'project-1', 'run-2', 'source-r1',
    [
      { segmentId: 's1', targetText: 'edited existing translation' },
      { segmentId: 's2', targetText: 'unchanged two' },
    ],
    10,
  );
  assert.equal(deferred, false);
  assert.equal(store.events.length, 0);
});

test('refresh after the accepted-sample increment reaches the threshold', () => {
  const store = profileStore(baseProfile);
  const samples = [
    { segmentId: 's1', targetText: 'unchanged one' },
    { segmentId: 's2', targetText: 'unchanged two' },
    ...Array.from({ length: 8 }, (_, index) => ({
      segmentId: 'new-' + index,
      targetText: 'new accepted sample ' + index,
    })),
  ];
  const deferred = shouldDeferIncrementalProfileRefresh(
    store, 'project-1', 'run-2', 'source-r1', samples, 18,
  );
  assert.equal(deferred, false);
});

test('legacy or user-managed profiles are not blocked by the incremental model-profile gate', () => {
  const legacy = profileStore({
    ...baseProfile,
    sampleSegmentFingerprints: undefined,
  });
  assert.equal(shouldDeferIncrementalProfileRefresh(
    legacy, 'project-1', 'run-2', 'source-r1',
    [{ segmentId: 's3', targetText: 'new sample' }], 11,
  ), false);

  const userManaged = profileStore({
    ...baseProfile,
    confirmationSource: 'user-modified',
  });
  assert.equal(shouldDeferIncrementalProfileRefresh(
    userManaged, 'project-1', 'run-2', 'source-r1',
    [{ segmentId: 's3', targetText: 'new sample' }], 11,
  ), false);
});

test('user rejection and user-managed confirmation skip automatic profile analysis on the same source revision', () => {
  assert.equal(profileRefreshSkipReason({
    status: 'rejected', sourceRevisionId: 'source-r1',
  }, 'source-r1'), 'user-rejected-profile-remains-disabled');
  assert.equal(profileRefreshSkipReason({
    status: 'confirmed', confirmationSource: 'user-modified', sourceRevisionId: 'source-r1',
  }, 'source-r1'), 'user-managed-profile-has-priority');
  assert.equal(profileRefreshSkipReason({
    status: 'confirmed', confirmationSource: 'user-confirmed', sourceRevisionId: 'source-r1',
  }, 'source-r1'), 'user-managed-profile-has-priority');
  assert.equal(profileRefreshSkipReason({
    status: 'confirmed', confirmationSource: 'user-confirmed', sourceRevisionId: 'source-r1',
  }, 'source-r2'), null, 'a new source revision may build a fresh target-language profile');
});
