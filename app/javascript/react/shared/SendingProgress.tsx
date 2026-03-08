import React, { useState, useEffect, useRef } from 'react';
import { apiFetch } from './helpers';

// ─── Sending Progress Bar ──────────────────────────────────────
//
// Shown when a batch email run transitions to 'sending'.
// Polls statusUrl every 2s for run-level counts (sent_count, etc.)
// and listUrl for individual email statuses (sidebar dots).
//
// Flow:
//   run.status === 'sending'
//     │
//     ├─ Every 2s poll tick:
//     │   ├─ GET statusUrl → update progress bar
//     │   ├─ GET listUrl → onEmailsUpdate(items, counts)
//     │   └─ If status !== 'sending' → onComplete(updatedRun)
//     │
//     └─ Bar disappears when parent sets run.status !== 'sending'

interface RunStatus {
  status: string;
  total_count: number;
  sent_count: number;
  skipped_count: number;
  failed_count?: number;
  [key: string]: unknown;
}

interface EmailItem {
  id: number;
  status: string;
  [key: string]: unknown;
}

interface SendingProgressProps {
  run: RunStatus;
  statusUrl: string;
  listUrl: string;
  csrfToken: string;
  onComplete: (run: RunStatus) => void;
  onEmailsUpdate?: (emails: EmailItem[], counts?: Record<string, number>) => void;
}

export default function SendingProgress({
  run, statusUrl, listUrl, csrfToken, onComplete, onEmailsUpdate,
}: SendingProgressProps) {
  const [status, setStatus] = useState<RunStatus>(run);
  const intervalRef = useRef<number | null>(null);

  useEffect(() => {
    if (status.status !== 'sending') return;

    intervalRef.current = window.setInterval(async () => {
      try {
        // Poll run-level status for progress bar
        const res = await apiFetch(statusUrl, csrfToken);
        const data = await res.json();
        const updated = { ...status, ...data };
        setStatus(updated);

        // Poll email list for sidebar dot updates
        if (onEmailsUpdate) {
          try {
            const listRes = await apiFetch(listUrl, csrfToken);
            const listData = await listRes.json();
            onEmailsUpdate(listData.items || listData, listData.counts);
          } catch (e) {
            console.error('[SendingProgress] list poll error:', e);
          }
        }

        if (data.status !== 'sending') {
          if (intervalRef.current) clearInterval(intervalRef.current);
          onComplete(updated);
        }
      } catch (e) {
        console.error('[SendingProgress] status poll error:', e);
      }
    }, 2000);

    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [status.status]);

  const processed = status.sent_count + status.skipped_count + (status.failed_count || 0);
  const pct = status.total_count > 0
    ? Math.min(Math.round((processed / status.total_count) * 100), 100)
    : 0;

  return (
    <div className="p-4 bg-emerald-50 rounded-md mb-4">
      <div className="font-semibold mb-2">Sending emails...</div>
      <div className="bg-gray-200 rounded h-2 mb-2">
        <div className="bg-emerald-600 rounded h-2 transition-[width] duration-300" style={{ width: `${pct}%` }} />
      </div>
      <div className="text-[13px] text-gray-500">
        {processed} / {status.total_count} ({pct}%)
        {status.sent_count > 0 && <span> · {status.sent_count} sent</span>}
        {status.skipped_count > 0 && <span> · {status.skipped_count} skipped</span>}
        {(status.failed_count || 0) > 0 && <span className="text-red-600"> · {status.failed_count} failed</span>}
      </div>
    </div>
  );
}
