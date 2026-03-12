import React from 'react';
import type { ScoreHistoryEntry } from './OutreachTypes';
import type { MembershipData } from './ReviewerTypes';
import { ScoreSparkline } from './ScoreSparkline';
import { SocialProfileCard } from './SocialProfileCard';

interface ApplicationSnapshotProps {
  membership: MembershipData;
  scoreHistory: ScoreHistoryEntry[] | null;
}

export function ApplicationSnapshot({ membership, scoreHistory }: ApplicationSnapshotProps) {
  return (
    <div className="px-4 py-3 border-b border-gray-200 bg-gray-50/50 max-h-[300px] overflow-y-auto">
      <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
        {membership.user.location && (
          <>
            <span className="text-gray-400">Location</span>
            <span>{membership.user.location}</span>
          </>
        )}
        {membership.user.civic_issues && (
          <>
            <span className="text-gray-400">Civic Issues</span>
            <span className="line-clamp-3">{membership.user.civic_issues}</span>
          </>
        )}
        {membership.user.why_join && (
          <>
            <span className="text-gray-400">Why Join</span>
            <span className="line-clamp-3">{membership.user.why_join}</span>
          </>
        )}
      </div>
      {membership.screening && (
        <div className="mt-3 flex items-center gap-2">
          <span className="text-xs text-gray-400">Score:</span>
          <ScoreSparkline
            scoreHistory={scoreHistory || []}
            currentScore={membership.screening.affinity_score}
          />
          {membership.screening.recommendation && (
            <span className={`text-xs px-1.5 py-px rounded font-medium ${
              membership.screening.recommendation === 'approve' ? 'bg-emerald-100 text-emerald-700' :
              membership.screening.recommendation === 'reject' ? 'bg-red-100 text-red-700' :
              'bg-gray-100 text-gray-600'
            }`}>
              {membership.screening.recommendation}
            </span>
          )}
        </div>
      )}
      {membership.social_connections.length > 0 && (
        <div className="mt-3">
          <SocialProfileCard
            snapshot={null}
            socialConnections={membership.social_connections}
          />
        </div>
      )}
    </div>
  );
}
