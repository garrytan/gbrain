import React from 'react';
import type { SocialConnection } from '../shared/types';

interface ProfileSnapshot {
  linkedin?: {
    name?: string;
    headline?: string;
    about?: string;
    experiences?: Array<{ title: string; company: string }>;
  };
  x?: {
    profile?: {
      username?: string;
      name?: string;
      description?: string;
      public_metrics?: {
        followers_count?: number;
        following_count?: number;
      };
    };
    tweets?: Array<{ text: string }>;
  };
}

interface SocialProfileCardProps {
  snapshot: ProfileSnapshot | null;
  socialConnections: SocialConnection[];
}

function formatNumber(n: number | undefined): string {
  if (!n) return '0';
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function SocialProfileCard({ snapshot, socialConnections }: SocialProfileCardProps) {
  if (!snapshot && !socialConnections.length) return null;

  const linkedin = snapshot?.linkedin;
  const x = snapshot?.x;

  return (
    <div className="space-y-3 text-sm">
      {/* LinkedIn */}
      {linkedin && (
        <div className="border border-gray-200 rounded-lg p-3">
          <div className="flex items-center gap-2 mb-1">
            <span className="text-blue-600 font-medium text-xs uppercase tracking-wide">LinkedIn</span>
            {linkedin.name && <span className="font-medium text-gray-800">{linkedin.name}</span>}
          </div>
          {linkedin.headline && (
            <p className="text-gray-600 text-xs mb-1">{linkedin.headline}</p>
          )}
          {linkedin.about && (
            <p className="text-gray-500 text-xs line-clamp-3">{linkedin.about}</p>
          )}
          {linkedin.experiences?.slice(0, 2).map((exp, i) => (
            <div key={i} className="text-xs text-gray-500 mt-1">
              {exp.title} at {exp.company}
            </div>
          ))}
        </div>
      )}

      {/* X/Twitter */}
      {x?.profile && (
        <div className="border border-gray-200 rounded-lg p-3">
          <div className="flex items-center gap-2 mb-1">
            <span className="text-gray-800 font-medium text-xs uppercase tracking-wide">X</span>
            {x.profile.username && (
              <span className="text-gray-500 text-xs">@{x.profile.username}</span>
            )}
            {x.profile.public_metrics && (
              <span className="text-gray-400 text-xs ml-auto">
                {formatNumber(x.profile.public_metrics.followers_count)} followers
              </span>
            )}
          </div>
          {x.profile.description && (
            <p className="text-gray-600 text-xs mb-1">{x.profile.description}</p>
          )}
          {x.tweets?.slice(0, 2).map((tweet, i) => (
            <div key={i} className="text-xs text-gray-500 mt-1 border-l-2 border-gray-200 pl-2 line-clamp-2">
              {tweet.text}
            </div>
          ))}
        </div>
      )}

      {/* Connected accounts (not in snapshot) */}
      {socialConnections.filter(sc => !snapshot?.[sc.provider as keyof ProfileSnapshot]).length > 0 && (
        <div className="flex gap-2 flex-wrap">
          {socialConnections.filter(sc => !snapshot?.[sc.provider as keyof ProfileSnapshot]).map((sc, i) => (
            <span key={i} className="inline-flex items-center gap-1 text-xs text-gray-500 bg-gray-100 rounded px-2 py-0.5">
              {sc.provider}: {sc.username || 'connected'}
              {sc.verified && <span className="text-green-500">&#10003;</span>}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
