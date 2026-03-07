import React, { useState } from 'react';

export interface EvidenceItem {
  title: string;
  url: string;
  date?: string;
  key_quote?: string;
  source?: string;
}

export interface Cluster {
  headline: string;
  label?: string;
  angle?: string;
  why_interesting?: string;
  worthiness_score: number;
  evidence_preview: EvidenceItem[];
  editorial_brief?: string;
}

export interface SearchResult {
  clusters: Cluster[];
  query: string;
  article_count: number;
  source_counts?: { perplexity: number; exa: number; captain: number };
}

// Map Captain dataset domains to short newspaper labels
const NEWSPAPER_LABELS: Record<string, string> = {
  'washingtonpost.com': 'WaPo',
  'nytimes.com': 'NYT',
  'sfstandard.com': 'SF Std',
  'newyorker.com': 'New Yorker',
  'theatlantic.com': 'Atlantic',
  'latimes.com': 'LA Times',
  'sacbee.com': 'Sac Bee',
  'sfchronicle.com': 'SF Chron',
  'mercurynews.com': 'Mercury',
};

export function scoreBadgeColor(score: number): string {
  if (score >= 80) return 'bg-green-600';
  if (score >= 50) return 'bg-yellow-600';
  return 'bg-gray-600 opacity-60';
}

export function domainFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function newspaperLabel(url: string): string | null {
  const domain = domainFromUrl(url);
  return NEWSPAPER_LABELS[domain] || null;
}

export function sourceCountsSummary(articleCount: number, sourceCounts?: { perplexity: number; exa: number; captain: number }): string {
  if (!sourceCounts) return `${articleCount} articles`;
  const parts: string[] = [];
  if (sourceCounts.perplexity > 0) parts.push(`${sourceCounts.perplexity} web`);
  if (sourceCounts.exa > 0) parts.push(`${sourceCounts.exa} search`);
  if (sourceCounts.captain > 0) parts.push(`${sourceCounts.captain} newspapers`);
  if (parts.length === 0) return `${articleCount} articles`;
  return `${articleCount} articles (${parts.join(', ')})`;
}

export function ClusterCard({ cluster, onAddCluster, onAddUrl }: {
  cluster: Cluster;
  onAddCluster?: (text: string) => void;
  onAddUrl?: (url: string) => void;
}) {
  const [flashCluster, setFlashCluster] = useState(false);
  const [flashedUrls, setFlashedUrls] = useState<Set<string>>(new Set());

  const handleAddCluster = () => {
    if (!onAddCluster) return;
    const urls = cluster.evidence_preview.map(ev => ev.url).join('\n');
    onAddCluster(`# ${cluster.headline}\n${urls}\n`);
    setFlashCluster(true);
    setTimeout(() => setFlashCluster(false), 600);
  };

  const handleAddUrl = (url: string) => {
    if (!onAddUrl) return;
    onAddUrl(`${url}\n`);
    setFlashedUrls(prev => new Set(prev).add(url));
    setTimeout(() => {
      setFlashedUrls(prev => {
        const next = new Set(prev);
        next.delete(url);
        return next;
      });
    }, 600);
  };

  return (
    <div className="p-3 bg-black/20 rounded mb-2" data-testid="cluster-card">
      <div className="flex items-start justify-between gap-2 mb-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`shrink-0 px-1.5 py-0.5 text-xs font-bold rounded ${scoreBadgeColor(cluster.worthiness_score)}`} data-testid="score-badge">
            {cluster.worthiness_score}
          </span>
          <strong className="text-sm truncate">{cluster.headline}</strong>
          {cluster.label && (
            <span className="shrink-0 text-[10px] font-medium text-white/60 bg-white/10 px-1.5 py-0.5 rounded" data-testid="provider-badge">
              {cluster.label === 'web' ? 'Web' : cluster.label === 'search' ? 'Search' : cluster.label === 'newspapers' ? 'Newspapers' : cluster.label}
            </span>
          )}
        </div>
        {onAddCluster && (
          <button
            onClick={handleAddCluster}
            className={`shrink-0 px-2 py-0.5 text-xs font-medium rounded transition-colors ${flashCluster ? 'bg-green-500' : 'bg-white/20 hover:bg-white/30'}`}
            data-testid="add-cluster-btn"
            title="Add all URLs from this cluster"
          >
            +
          </button>
        )}
      </div>

      {cluster.why_interesting && (
        <p className="text-xs opacity-80 mb-2">{cluster.why_interesting}</p>
      )}

      <div className="space-y-1">
        {cluster.evidence_preview.map((ev, i) => {
          const label = newspaperLabel(ev.url);
          return (
            <div key={i} className="flex items-center gap-2 text-xs" data-testid="evidence-item">
              {onAddUrl && (
                <button
                  onClick={() => handleAddUrl(ev.url)}
                  className={`shrink-0 px-1.5 py-0.5 rounded transition-colors ${flashedUrls.has(ev.url) ? 'bg-green-500' : 'bg-white/10 hover:bg-white/20'}`}
                  data-testid="add-url-btn"
                  title="Add this URL"
                >
                  +
                </button>
              )}
              {label && (
                <span className="shrink-0 px-1 py-0.5 text-[10px] font-medium rounded bg-blue-500/20 text-blue-300" data-testid="newspaper-badge">
                  {label}
                </span>
              )}
              <a href={ev.url} target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 truncate">
                {ev.title || domainFromUrl(ev.url)}
              </a>
              {!label && <span className="shrink-0 opacity-50">{domainFromUrl(ev.url)}</span>}
              {ev.date && <span className="shrink-0 opacity-40">{ev.date}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
