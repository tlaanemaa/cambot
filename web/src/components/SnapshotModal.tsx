import { type ReactElement, useEffect, useId } from 'react';
import { Download, Trash2, X } from 'lucide-react';
import type { SnapshotRecord } from '@cambot/shared';
import { cambotApi } from '../lib/api';
import { formatBytes, formatSnapshotTimestamp } from '../lib/format';

export interface SnapshotModalProps {
  snapshot: SnapshotRecord | null;
  deleting?: boolean;
  onClose: () => void;
  onDelete: (id: string) => void;
}

/**
 * Accessible lightbox modal for previewing, downloading via plain HTTP,
 * or deleting a captured snapshot.
 */
export function SnapshotModal(props: SnapshotModalProps): ReactElement | null {
  const { snapshot, deleting = false, onClose, onDelete } = props;
  const titleId = useId();

  useEffect(() => {
    if (!snapshot) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [snapshot, onClose]);

  if (!snapshot) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
    >
      <div className="flex w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-[#0f141e] shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
          <div className="min-w-0">
            <h2
              id={titleId}
              className="truncate font-mono text-xs font-semibold text-slate-100 sm:text-sm"
            >
              {snapshot.filename}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close snapshot preview"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-800 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex max-h-[70vh] items-center justify-center overflow-hidden bg-black/70">
          <img
            src={cambotApi.snapshotUrl(snapshot.id)}
            alt={`Snapshot ${snapshot.filename}`}
            className="max-h-[70vh] w-full object-contain"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-2 font-mono text-slate-400">
            <span>
              {formatSnapshotTimestamp(snapshot.createdAt, {
                includeYear: true,
                includeSeconds: true,
              })}
            </span>
            <span className="text-slate-600">·</span>
            <span>{`${snapshot.width} × ${snapshot.height}`}</span>
            <span className="text-slate-600">·</span>
            <span>{formatBytes(snapshot.sizeBytes)}</span>
          </div>

          <div className="flex items-center gap-2">
            <a
              href={cambotApi.snapshotDownloadUrl(snapshot.id)}
              download={snapshot.filename}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-400 px-3.5 py-1.5 font-semibold text-slate-950 transition hover:bg-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-200"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Download</span>
            </a>
            <button
              type="button"
              disabled={deleting}
              onClick={() => onDelete(snapshot.id)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/35 bg-red-500/15 px-3.5 py-1.5 font-semibold text-red-200 transition hover:bg-red-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{deleting ? 'Deleting…' : 'Delete'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
