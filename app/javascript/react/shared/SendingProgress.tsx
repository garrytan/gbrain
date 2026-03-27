import React, { useState, useEffect, useRef } from 'react';
import { apiFetch } from './helpers';

// ─── Sending Progress Bar ──────────────────────────────────────
//
// Shown when a batch email run transitions to 'sending'.
// Polls statusUrl every 2s for run-level counts (sent_count, etc.)
// and listUrl for individual email statuses (sidebar dots).
//
// Grace period: the controller marks the run as "sending" before enqueuing
// the background job, but as defense-in-depth against slow workers or stale
// cache, we require 3 consecutive non-sending polls before calling onComplete.
//
// Flow:
//   run.status === 'sending'
//     │
//     ├─ Every 2s poll tick:
//     │   ├─ GET statusUrl → update progress bar
//     │   ├─ GET listUrl → onEmailsUpdate(items, counts)
//     │   └─ If status !== 'sending' for 3 consecutive polls → onComplete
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

const GRACE_POLLS = 3;

export default function SendingProgress({
  run, statusUrl, listUrl, csrfToken, onComplete, onEmailsUpdate,
}: SendingProgressProps) {
  const [displayStatus, setDisplayStatus] = useState<RunStatus>(run);
  const intervalRef = useRef<number | null>(null);
  const nonSendingCountRef = useRef(0);
  const activeRef = useRef(true);
  // Store callbacks in refs so the interval closure always sees the latest
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onEmailsUpdateRef = useRef(onEmailsUpdate);
  onEmailsUpdateRef.current = onEmailsUpdate;

  useEffect(() => {
    activeRef.current = true;
    nonSendingCountRef.current = 0;

    intervalRef.current = window.setInterval(async () => {
      if (!activeRef.current) return;
      try {
        const res = await apiFetch(statusUrl, csrfToken);
        const data = await res.json();
        // Always update display counts (progress bar, sent/failed numbers)
        setDisplayStatus(prev => ({ ...prev, ...data }));

        // Poll email list for sidebar dot updates
        if (onEmailsUpdateRef.current) {
          try {
            const listRes = await apiFetch(listUrl, csrfToken);
            const listData = await listRes.json();
            onEmailsUpdateRef.current(listData.items || listData, listData.counts);
          } catch (e) {
            console.error('[SendingProgress] list poll error:', e);
          }
        }

        if (data.status !== 'sending') {
          nonSendingCountRef.current++;
          if (nonSendingCountRef.current >= GRACE_POLLS) {
            activeRef.current = false;
            if (intervalRef.current) clearInterval(intervalRef.current);
            onCompleteRef.current({ ...displayStatus, ...data });
          }
        } else {
          nonSendingCountRef.current = 0;
        }
      } catch (e) {
        console.error('[SendingProgress] status poll error:', e);
      }
    }, 2000);

    return () => {
      activeRef.current = false;
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, []); // Run once on mount — refs handle state changes

  const processed = displayStatus.sent_count + displayStatus.skipped_count + (displayStatus.failed_count || 0);
  const pct = displayStatus.total_count > 0
    ? Math.min(Math.round((processed / displayStatus.total_count) * 100), 100)
    : 0;

  return (
    <div className="p-4 bg-emerald-50 rounded-md mb-4">
      <div className="font-semibold mb-2">Sending emails...</div>
      <div className="bg-gray-200 rounded h-2 mb-2">
        <div className="bg-emerald-600 rounded h-2 transition-[width] duration-300" style={{ width: `${pct}%` }} />
      </div>
      <div className="text-[13px] text-gray-500">
        {processed} / {displayStatus.total_count} ({pct}%)
        {displayStatus.sent_count > 0 && <span> · {displayStatus.sent_count} sent</span>}
        {displayStatus.skipped_count > 0 && <span> · {displayStatus.skipped_count} skipped</span>}
        {(displayStatus.failed_count || 0) > 0 && <span className="text-red-600"> · {displayStatus.failed_count} failed</span>}
      </div>
    </div>
  );
}
