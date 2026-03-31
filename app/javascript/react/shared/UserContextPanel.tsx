import React from 'react';
import { scoreColor, scoreBadge, timeAgo } from './helpers';
import { UserNotesWidget } from '../UserNotesWidget';
import type { SocialConnection, Memory, ScreeningFlag } from './types';

function ratingColor(rating: number): string {
  if (rating <= 2) return '#dc2626';
  if (rating >= 4) return '#059669';
  return '#6b7280';
}

export interface UserContextPanelProps {
  name: string;
  email: string;
  userId?: number | null;
  affinityScore: number | null;
  adminRating?: number | null;
  adminSummary: string | null;
  membershipStatus?: string | null;
  location?: string | null;
  appliedAt?: string | null;
  approvedAt?: string | null;
  approvedBy?: { id: number; name: string } | null;
  lifetime?: boolean;
  recommendation?: string | null;
  affinityReasoning?: string | null;
  blocked?: boolean;
  flags?: ScreeningFlag[] | null;
  essays?: Record<string, string | null> | null;
  socialConnections: SocialConnection[];
  memories: Memory[];
  csrfToken?: string | null;
}

const ESSAY_LABELS: Record<string, string> = {
  why_join: 'Why join',
  civic_issues: 'Civic issues',
  most_broken: 'Most broken',
  influential_leader: 'Influential leader',
  grew_up: 'Grew up',
  civic_anger_story: 'Civic anger story',
};

export function UserContextPanel({
  name, email, userId, affinityScore, adminRating, adminSummary, membershipStatus,
  location, appliedAt, approvedAt, approvedBy, lifetime,
  recommendation, affinityReasoning, blocked, flags, essays,
  socialConnections, memories, csrfToken, children,
}: UserContextPanelProps & { children?: React.ReactNode }) {
  const hasEssays = essays && Object.values(essays).some(v => v);

  return (
    <div className="flex-1 overflow-y-auto p-3">
      <div className="mb-2.5 overflow-hidden">
        <div className="flex items-center gap-2">
          {userId ? (
            <a href={`/admin/users/${userId}`} className="text-sm font-semibold truncate text-inherit no-underline hover:underline" target="_blank" rel="noopener noreferrer">
              {name}
            </a>
          ) : (
            <span className="text-sm font-semibold truncate">{name}</span>
          )}
          {blocked && (
            <span className="text-xs bg-red-600 text-white px-1.5 py-px rounded font-semibold uppercase">Blocked</span>
          )}
          {lifetime && (
            <span className="text-xs bg-amber-400 text-amber-900 px-1.5 py-px rounded font-semibold">Lifetime</span>
          )}
        </div>
        <div className="text-xs text-gray-500 truncate">
          {location && <span>{location} {'\u00B7'} </span>}
          {email}
          {appliedAt && <span> {'\u00B7'} Applied {timeAgo(appliedAt)}</span>}
        </div>
        {approvedBy && (
          <div className="flex items-center gap-1.5 mt-1.5 text-xs">
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-emerald-50 text-emerald-700 font-medium">
              {'\u2713'} Approved by {approvedBy.name}
            </span>
            {approvedAt && (
              <span className="text-gray-400">{timeAgo(approvedAt)}</span>
            )}
          </div>
        )}
      </div>

      <div className="flex gap-1.5 mb-2.5 flex-wrap">
        {affinityScore != null && (
          <span className="text-xs px-2 py-0.5 rounded-sm font-semibold" style={{
            background: scoreColor(affinityScore) + '18', color: scoreColor(affinityScore),
          }}>
            {affinityScore} - {scoreBadge(affinityScore)}
          </span>
        )}
        {adminRating != null && (
          <span className="text-[10px] px-1.5 py-0.5 rounded-sm font-semibold" style={{
            background: ratingColor(adminRating) + '18', color: ratingColor(adminRating),
          }}>
            {'\u2605'}{adminRating}
          </span>
        )}
        {recommendation && (
          <span className="text-xs text-gray-500">{recommendation}</span>
        )}
        {membershipStatus && !recommendation && (
          <span className="text-xs px-2 py-0.5 rounded-sm bg-gray-100 text-gray-500">
            {membershipStatus}
          </span>
        )}
      </div>

      {socialConnections.length > 0 && (
        <div className="flex gap-1.5 mb-2.5 flex-wrap">
          {socialConnections.map((sc, i) => (
            <a key={i} href={sc.profile_url || '#'} target="_blank" rel="noopener noreferrer"
              className="text-xs text-blue-600 no-underline">
              {sc.provider === 'x' ? `@${sc.username}` : sc.provider}
              {sc.verified && ' \u2713'}
            </a>
          ))}
        </div>
      )}

      {adminSummary && (
        <div className="text-xs text-gray-700 italic mb-2.5 p-2 bg-gray-50 rounded">
          "{adminSummary}"
        </div>
      )}

      {flags && flags.length > 0 && (
        <div className="mb-2.5 flex gap-1 flex-wrap">
          {flags.map((flag, i) => {
            const isPositive = flag.severity === 'positive';
            const bg = isPositive ? '#f0fdf4' : flag.severity === 'high' ? '#fef2f2' : '#fffbeb';
            const color = isPositive ? '#059669' : flag.severity === 'high' ? '#dc2626' : '#d97706';
            return (
              <span key={i} className="inline-block text-xs px-1.5 py-0.5 rounded mr-1 mb-0.5" style={{ background: bg, color }}>
                {flag.detail || flag.category}
              </span>
            );
          })}
        </div>
      )}

      {children}

      {userId && csrfToken && (
        <div className="border-t border-gray-200 pt-2 mb-2.5">
          <UserNotesWidget userId={userId} csrfToken={csrfToken} />
        </div>
      )}

      {memories.length > 0 && (
        <div className="border-t border-gray-200 pt-2 mb-2.5">
          <div className="text-[11px] font-semibold text-gray-400 mb-1 uppercase tracking-wide">Memories</div>
          {memories.map((m, i) => (
            <div key={i} className="text-xs mb-[3px] flex gap-1">
              <span className="text-gray-400 shrink-0">{m.category}:</span>
              <span className="text-gray-700">{m.content}</span>
            </div>
          ))}
        </div>
      )}

      {hasEssays && (
        <div className="border-t border-gray-200 pt-2">
          <div className="text-[11px] font-semibold text-gray-400 mb-1 uppercase tracking-wide">Essays</div>
          {Object.entries(essays!).filter(([, val]) => val).map(([key, val]) => (
            <div key={key} className="mb-2">
              <div className="text-[10px] font-semibold text-gray-400 uppercase mb-0.5">{ESSAY_LABELS[key] || key}</div>
              <div className="text-xs text-gray-700 leading-snug">{val}</div>
            </div>
          ))}
        </div>
      )}

      {affinityReasoning && (
        <div className="border-t border-gray-200 pt-2 mt-2">
          <div className="text-[11px] font-semibold text-gray-400 mb-1 uppercase tracking-wide">Screening Reasoning</div>
          <div className="text-xs text-gray-700 leading-snug">{affinityReasoning}</div>
        </div>
      )}

    </div>
  );
}
