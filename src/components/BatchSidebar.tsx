import { Loader2 } from 'lucide-react';
import { computeQueueProgress } from '../dsp/queueProgress';
import { VERDICT_META, type QueueItem } from '../dsp/types';

interface BatchSidebarProps {
  items: QueueItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

function formatCompactSubline(item: QueueItem): string {
  if (item.state === 'done' && item.result) {
    const { metadata, metrics, cutoffKhz } = item.result;
    const srKhz = (metadata.sampleRate / 1000).toFixed(1).replace(/\.0$/, '');
    const depth = metadata.bitDepth ? `${metadata.bitDepth}b` : metadata.container;
    const bw =
      cutoffKhz !== null
        ? `${cutoffKhz.toFixed(1)} kHz`
        : metrics.frameCutoffMedianKhz !== null
          ? `${metrics.frameCutoffMedianKhz.toFixed(1)} kHz`
          : `${(metrics.effectiveNyquist / 1000).toFixed(1)} kHz`;
    return `${srKhz}k · ${depth} · ${bw}`;
  }
  if (item.state === 'rejected') return 'Rejected · Security check';
  if (item.state === 'error') return 'Decode error';
  return item.stageLabel ?? 'Queued…';
}

export function BatchSidebar({ items, selectedId, onSelect }: BatchSidebarProps) {
  const progress = computeQueueProgress(items);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (items.length <= 1) return;
    const currentIdx = items.findIndex((i) => i.id === selectedId);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = items[(currentIdx + 1) % items.length];
      if (next) onSelect(next.id);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = items[(currentIdx - 1 + items.length) % items.length];
      if (prev) onSelect(prev.id);
    }
  };

  return (
    <aside
      aria-label="Audio inspection queue"
      onKeyDown={handleKeyDown}
      className="flex w-full shrink-0 flex-col overflow-hidden rounded-xl border border-black/[0.08] bg-white lg:sticky lg:top-14 lg:max-h-[calc(100vh-4.5rem)] lg:w-[268px] dark:border-white/[0.08] dark:bg-[#111113]"
    >
      {/* Global segmented aggregate queue progress indicator */}
      <div
        className="border-b border-black/[0.07] px-3 py-2.5 dark:border-white/[0.07]"
        data-testid="batch-global-progress"
        data-finished={progress.completed}
        data-active={progress.active}
        data-pending={progress.pending}
      >
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-medium uppercase tracking-[0.06em] text-zinc-500">
            Queue
          </span>
          <span className="font-mono text-[11px] text-zinc-600 dark:text-zinc-400 tabular-nums">
            {progress.completed}/{progress.total} · {progress.percent}%
          </span>
        </div>

        <div
          role="progressbar"
          aria-label="Queue analysis progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress.percent}
          aria-valuetext={`${progress.completed} finished, ${progress.active} active, ${progress.pending} pending out of ${progress.total}`}
          className="flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-200/90 dark:bg-zinc-800"
        >
          {progress.finishedPercent > 0 && (
            <div
              data-testid="progress-segment-finished"
              className="h-full bg-emerald-500 transition-[width] duration-300 ease-out"
              style={{ width: `${progress.finishedPercent}%` }}
            />
          )}
          {progress.activePercent > 0 && (
            <div
              data-testid="progress-segment-active"
              className="h-full animate-pulse bg-blue-500 transition-[width] duration-300 ease-out"
              style={{ width: `${progress.activePercent}%` }}
            />
          )}
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[10px] text-zinc-500 tabular-nums">
          <span className="inline-flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
            <span>{progress.completed} done</span>
          </span>
          <span
            className={`inline-flex items-center gap-1 ${
              progress.active > 0 ? 'text-blue-600 dark:text-blue-400' : ''
            }`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-blue-500" aria-hidden="true" />
            <span>{progress.active} active</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span
              className="h-1.5 w-1.5 rounded-full bg-zinc-300 dark:bg-zinc-600"
              aria-hidden="true"
            />
            <span>{progress.pending} pending</span>
          </span>
        </div>
      </div>

      {/* Dense macOS source list */}
      <div
        role="listbox"
        aria-label="Files"
        className="flex-1 space-y-0.5 overflow-y-auto p-1.5"
      >
        {items.map((item) => {
          const isSelected = item.id === selectedId;
          const isProcessing =
            item.state === 'validating' || item.state === 'analyzing';

          let dotClass = 'bg-zinc-300 dark:bg-zinc-600';
          if (item.state === 'done' && item.result) {
            dotClass = VERDICT_META[item.result.verdict].dotClass;
          } else if (item.state === 'rejected' || item.state === 'error') {
            dotClass = 'bg-red-500';
          }

          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={isSelected}
              onClick={() => onSelect(item.id)}
              className={`group flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-black/[0.06] dark:bg-white/[0.07]'
                  : 'hover:bg-black/[0.03] dark:hover:bg-white/[0.035]'
              }`}
            >
              <span className="mt-[5px] flex h-2 w-2 shrink-0 items-center justify-center">
                {isProcessing ? (
                  <Loader2
                    className="h-3 w-3 animate-spin text-blue-500"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className={`h-[7px] w-[7px] rounded-full ${dotClass}`}
                    aria-hidden="true"
                  />
                )}
              </span>

              <span className="min-w-0 flex-1">
                <span
                  className={`block truncate text-[12.5px] leading-snug ${
                    isSelected
                      ? 'font-medium text-zinc-950 dark:text-zinc-50'
                      : 'font-normal text-zinc-800 dark:text-zinc-300'
                  }`}
                  title={item.displayName}
                >
                  {item.displayName}
                </span>
                <span className="mt-0.5 block truncate font-mono text-[10.5px] text-zinc-500 tabular-nums">
                  {formatCompactSubline(item)}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </aside>
  );
}
