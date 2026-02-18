import React from 'react';
import { scoreColor } from './helpers';
import type { SocialConnection, Memory } from './types';

export interface UserInfoPanelProps {
  name: string;
  email: string;
  affinityScore: number | null;
  adminSummary: string | null;
  membershipStatus?: string | null;
  socialConnections: SocialConnection[];
  memories: Memory[];
  userId?: number | null;
}

export function UserInfoPanel({ name, email, affinityScore, adminSummary, membershipStatus, socialConnections, memories, userId }: UserInfoPanelProps) {
  return (
    <div className="p-3">
      <div className="mb-2.5 overflow-hidden">
        <div className="text-sm font-semibold truncate">
          {userId ? (
            <a href={`/admin/users/${userId}`} target="_blank" rel="noopener noreferrer" className="text-inherit no-underline hover:underline">
              {name}
            </a>
          ) : name}
        </div>
        <div className="text-xs text-gray-500 truncate">{email}</div>
      </div>

      <div className="flex gap-1.5 mb-2.5 flex-wrap">
        {affinityScore != null && (
          <span className="text-xs px-2 py-0.5 rounded-sm font-semibold" style={{
            background: scoreColor(affinityScore) + '18',
            color: scoreColor(affinityScore),
          }}>
            Score: {affinityScore}
          </span>
        )}
        {membershipStatus && (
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
            </a>
          ))}
        </div>
      )}

      {adminSummary && (
        <div className="text-xs text-gray-700 italic mb-2.5 p-2 bg-gray-50 rounded">
          {adminSummary}
        </div>
      )}

      {memories.length > 0 && (
        <div className="border-t border-gray-200 pt-2">
          <div className="text-[11px] font-semibold text-gray-400 mb-1 uppercase tracking-wide">Memories</div>
          {memories.map((m, i) => (
            <div key={i} className="text-xs mb-[3px] flex gap-1">
              <span className="text-gray-400 shrink-0">{m.category}:</span>
              <span className="text-gray-700">{m.content}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
