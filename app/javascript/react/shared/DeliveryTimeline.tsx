import React from 'react';

export interface DeliveryEvent {
  event_type: string;
  at: string;
}

interface DeliveryTimelineProps {
  events: DeliveryEvent[];
  className?: string;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' +
         d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/**
 * Compact delivery event timeline for sent emails.
 *
 * Renders: "Delivered Feb 21, 3:02 PM -> Opened Feb 21, 3:05 PM -> Clicked 2x"
 * Or:      "Bounced Feb 21, 3:02 PM" (in red)
 * Or:      "---" if no events yet.
 *
 * Used in: MembershipReviewer (StatusPane), InboxQueue (sent messages), DigestReviewer (sent emails)
 */
export default function DeliveryTimeline({ events, className }: DeliveryTimelineProps) {
  if (!events || events.length === 0) {
    return <span className={`text-gray-400 ${className || ''}`}>{'\u2014'}</span>;
  }

  const delivered = events.find(e => e.event_type === 'delivered');
  const opened = events.find(e => e.event_type === 'opened');
  const clicked = events.filter(e => e.event_type === 'clicked');
  const bounced = events.find(e => e.event_type === 'bounced' || e.event_type === 'complained');

  return (
    <span className={`text-[13px] ${className || ''}`} data-testid="delivery-timeline">
      {delivered && (
        <span className="text-emerald-600">{'\u2713'} Delivered {formatTime(delivered.at)}</span>
      )}
      {opened && (
        <span className="text-emerald-600"> {'\u2192'} Opened {formatTime(opened.at)}</span>
      )}
      {clicked.length > 0 && (
        <span className="text-emerald-600"> {'\u2192'} Clicked {clicked.length}x</span>
      )}
      {bounced && (
        <span className="text-red-600"> {'\u2717'} Bounced {formatTime(bounced.at)}</span>
      )}
      {!delivered && !opened && clicked.length === 0 && !bounced && (
        <span className="text-gray-400">
          {events.find(e => e.event_type === 'sent')
            ? `Sent ${formatTime(events.find(e => e.event_type === 'sent')!.at)}`
            : '\u2014'}
        </span>
      )}
    </span>
  );
}
