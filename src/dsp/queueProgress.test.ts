import test from 'node:test';
import assert from 'node:assert/strict';
import { computeQueueProgress } from './queueProgress';
import type { QueueItem } from './types';

function makeItem(
  id: string,
  state: QueueItem['state'],
  stageLabel?: string,
): QueueItem {
  return {
    id,
    displayName: `${id}.flac`,
    fileSize: 1024,
    state,
    stageLabel,
  };
}

test('computeQueueProgress handles empty queue', () => {
  const summary = computeQueueProgress([]);
  assert.deepEqual(summary, {
    total: 0,
    completed: 0,
    active: 0,
    pending: 0,
    inProgress: 0,
    percent: 0,
    finishedPercent: 0,
    activePercent: 0,
    pendingPercent: 0,
    isComplete: false,
  });
});

test('computeQueueProgress calculates weighted intermediate progress and segmented state shares', () => {
  const items: QueueItem[] = [
    makeItem('1', 'done'),
    makeItem('2', 'analyzing', 'Running spectral forensics…'),
    makeItem('3', 'validating', 'Validating header…'),
    makeItem('4', 'queued', 'Queued…'),
  ];
  // Weighted: (1 + 0.75 + 0.2 + 0) / 4 = 0.4875 -> 49%
  // Segments: 1 finished (25%), 2 active (50%), 1 pending (25%)
  const summary = computeQueueProgress(items);
  assert.equal(summary.total, 4);
  assert.equal(summary.completed, 1);
  assert.equal(summary.active, 2);
  assert.equal(summary.pending, 1);
  assert.equal(summary.inProgress, 3);
  assert.equal(summary.percent, 49);
  assert.equal(summary.finishedPercent, 25);
  assert.equal(summary.activePercent, 50);
  assert.equal(summary.pendingPercent, 25);
  assert.equal(summary.isComplete, false);
});

test('computeQueueProgress handles all-queued and all-active batches without hitting 100% early', () => {
  const allQueued = computeQueueProgress([
    makeItem('1', 'queued', 'Queued…'),
    makeItem('2', 'queued', 'Queued…'),
  ]);
  assert.equal(allQueued.finishedPercent, 0);
  assert.equal(allQueued.activePercent, 0);
  assert.equal(allQueued.pendingPercent, 100);
  assert.equal(allQueued.percent, 0);
  assert.equal(allQueued.isComplete, false);

  const allActive = computeQueueProgress([
    makeItem('1', 'analyzing', 'Running spectral forensics…'),
    makeItem('2', 'analyzing', 'Decoding & selecting transients…'),
  ]);
  assert.equal(allActive.completed, 0);
  assert.equal(allActive.active, 2);
  assert.equal(allActive.pending, 0);
  assert.equal(allActive.finishedPercent, 0);
  assert.equal(allActive.activePercent, 100);
  assert.equal(allActive.pendingPercent, 0);
  assert.equal(allActive.percent, 60);
  assert.equal(allActive.isComplete, false);
});

test('computeQueueProgress reaches 100% finished when all items are done, rejected, or errored', () => {
  const items: QueueItem[] = [
    makeItem('1', 'done'),
    makeItem('2', 'rejected'),
    makeItem('3', 'error'),
  ];
  const summary = computeQueueProgress(items);
  assert.deepEqual(summary, {
    total: 3,
    completed: 3,
    active: 0,
    pending: 0,
    inProgress: 0,
    percent: 100,
    finishedPercent: 100,
    activePercent: 0,
    pendingPercent: 0,
    isComplete: true,
  });
});
