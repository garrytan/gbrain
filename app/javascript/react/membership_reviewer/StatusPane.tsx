import React, { useState } from 'react';
import DeliveryTimeline from '../shared/DeliveryTimeline';
import type { WelcomeEmail, MembershipData } from './ReviewerTypes';

interface StatusPaneProps {
  welcomeEmail: WelcomeEmail | null;
  membership: MembershipData;
}

export function StatusPane({ welcomeEmail, membership }: StatusPaneProps) {
  const [expanded, setExpanded] = useState(false);

  if (!welcomeEmail) return null;

  const hasError = welcomeEmail.error_message || welcomeEmail.status === 'failed' || welcomeEmail.status === 'bounced';
  const isRetrying = welcomeEmail.status === 'sending' && welcomeEmail.retry_count > 0;
  const hasBounceEvents = (welcomeEmail.delivery_events || []).some(e => e.event_type === 'bounced' || e.event_type === 'complained');
  const autoExpand = hasError || isRetrying || hasBounceEvents;
  const isExpanded = expanded || autoExpand;

  const events = welcomeEmail.delivery_events || [];
  const delivered = events.find(e => e.event_type === 'delivered');
  const opened = events.find(e => e.event_type === 'opened');
  const clicked = events.filter(e => e.event_type === 'clicked');
  const bounced = events.find(e => e.event_type === 'bounced');

  // Build collapsed summary
  const summaryParts: string[] = [];
  if (welcomeEmail.approved_at) summaryParts.push('Approved');
  if (welcomeEmail.status === 'sent' || welcomeEmail.sent_at) summaryParts.push('Sent');
  if (delivered) summaryParts.push('Delivered');
  if (opened) summaryParts.push('Opened');
  if (clicked.length > 0) summaryParts.push(`Clicked ${clicked.length}x`);
  if (bounced) summaryParts.push('Bounced');
  if (welcomeEmail.status === 'failed') summaryParts.push('Failed');
  if (welcomeEmail.status === 'sending') summaryParts.push(isRetrying ? `Sending (retry ${welcomeEmail.retry_count})` : 'Sending');

  const summaryIcon = hasError || bounced ? '\u2717' : '\u2713';
  const summaryColor = hasError || bounced ? 'text-red-600' : 'text-emerald-600';

  if (!isExpanded) {
    return (
      <div
        className="px-4 py-1.5 border-b border-[var(--fog-dark,#d1d5db)] bg-[#fafafa] flex items-center gap-2 cursor-pointer shrink-0"
        onClick={() => setExpanded(true)}
        data-testid="status-pane-collapsed"
      >
        <span className="text-[13px] text-gray-400">{'\u24D8'}</span>
        <span className={`text-[13px] ${summaryColor}`}>
          {summaryIcon} {summaryParts.join(' \u00B7 ') || 'No status'}
        </span>
      </div>
    );
  }

  const formatTime = (iso: string | null) => {
    if (!iso) return null;
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' +
           d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };

  return (
    <div
      className={`px-4 py-2 border-b shrink-0 ${hasError ? 'border-red-200 bg-red-50/50' : 'border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]'}`}
      data-testid="status-pane-expanded"
    >
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[13px] text-gray-400">{'\u24D8'} Status</span>
        {!autoExpand && (
          <button onClick={() => setExpanded(false)} className="text-gray-400 text-xs cursor-pointer bg-transparent border-0">
            {'\u00D7'}
          </button>
        )}
      </div>
      <div className="grid grid-cols-[80px_1fr] gap-y-1 text-[13px]">
        {/* Membership */}
        <span className="text-gray-400">Membership</span>
        <span>
          {membership.status === 'approved'
            ? <span className="text-emerald-600">
                {'\u2713'} Approved
                {membership.approved_by && <span className="text-gray-500"> by {membership.approved_by.name}</span>}
                {membership.approved_at ? ' ' + formatTime(membership.approved_at) : ''}
              </span>
            : <span className="text-gray-400">{membership.status}</span>}
        </span>

        {/* Email */}
        <span className="text-gray-400">Email</span>
        <span>
          {welcomeEmail.status === 'failed'
            ? <span className="text-red-600">{'\u2717'} Failed {formatTime(welcomeEmail.sent_at)}</span>
            : welcomeEmail.status === 'sent'
              ? <span className="text-emerald-600">{'\u2713'} Sent {formatTime(welcomeEmail.sent_at)}</span>
              : welcomeEmail.status === 'sending'
                ? <span className="text-amber-600">{isRetrying ? `Sending (retry ${welcomeEmail.retry_count})` : 'Sending...'}</span>
                : <span className="text-gray-400">{welcomeEmail.status}</span>}
        </span>

        {/* Retries (only if any) */}
        {welcomeEmail.retry_count > 0 && (
          <>
            <span className="text-gray-400">Retries</span>
            <span>
              {Array.from({ length: Math.min(welcomeEmail.retry_count, 5) }, (_, i) => (
                <span key={i} className="text-amber-500">{'\u25CF'}</span>
              ))}
              {' '}{welcomeEmail.retry_count}/5
              {welcomeEmail.status === 'failed' && ' exhausted'}
            </span>
          </>
        )}

        {/* Error */}
        {welcomeEmail.error_message && (
          <>
            <span className="text-gray-400">Error</span>
            <span className="text-red-600 text-xs break-all">{welcomeEmail.error_message}</span>
          </>
        )}

        {/* Delivery */}
        <span className="text-gray-400">Delivery</span>
        <DeliveryTimeline events={events} />
      </div>
    </div>
  );
}
