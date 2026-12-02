import type { QueueItem } from './types';

export interface QueueProgressSummary {
  total: number;
  completed: number;
  active: number;
  pending: number;
  inProgress: number;
  percent: number;
  finishedPercent: number;
  activePercent: number;
  pendingPercent: number;
  isComplete: boolean;
}

function itemProgressWeight(item: QueueItem): number {
  switch (item.state) {
    case 'done':
    case 'rejected':
    case 'error':
      return 1;
    case 'analyzing': {
      const stage = item.stageLabel ?? '';
      if (stage.startsWith('Running spectral')) return 0.75;
      if (stage.startsWith('Decoding')) return 0.45;
      if (stage.startsWith('Inspecting')) return 0.3;
      return 0.5;
    }
    case 'validating':
      return 0.2;
    case 'queued':
    default:
      return 0;
  }
}

/**
 * Compute aggregate completion percentage (0–100) and segmented state breakdown
 * (finished / active / pending) across the current processing queue.
 * Caps weighted intermediate progress at 99% until every item reaches a terminal state.
 */
export function computeQueueProgress(items: ReadonlyArray<QueueItem>): QueueProgressSummary {
  const total = items.length;
  if (total === 0) {
    return {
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
    };
  }

  let completed = 0;
  let active = 0;
  let pending = 0;
  let weightSum = 0;

  for (const item of items) {
    const w = itemProgressWeight(item);
    weightSum += w;
    if (item.state === 'done' || item.state === 'rejected' || item.state === 'error') {
      completed++;
    } else if (item.state === 'validating' || item.state === 'analyzing') {
      active++;
    } else {
      pending++;
    }
  }

  const inProgress = total - completed;
  const isComplete = completed === total;
  const percent = isComplete
    ? 100
    : Math.min(99, Math.max(0, Math.round((weightSum / total) * 100)));

  const finishedPercent = Number(((completed / total) * 100).toFixed(2));
  const activePercent = Number(((active / total) * 100).toFixed(2));
  const pendingPercent = Number(
    Math.max(0, 100 - finishedPercent - activePercent).toFixed(2),
  );

  return {
    total,
    completed,
    active,
    pending,
    inProgress,
    percent,
    finishedPercent,
    activePercent,
    pendingPercent,
    isComplete,
  };
}
