import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';

// ─── Types ─────────────────────────────────────────────────────

export interface ContentAtom {
  id: string;
  type: AtomType;
  content: string;
  source: string;
  source_label: string;
  media_id?: number;
  media_url?: string;
  quote_tweet_url?: string;
  quote_author?: string;
  virality_score: number;
}

export type AtomType =
  | 'stat'
  | 'banger_take'
  | 'quote_tweet'
  | 'image'
  | 'verbatim_quote'
  | 'news_fact'
  | 'screenshottable'
  | 'named_person'
  | 'experimental_idea'
  | 'key_point'
  | 'link_card';

// ─── Constants ──────────────────────────────────────────────────

const TYPE_COLORS: Record<AtomType, string> = {
  stat: '#3B82F6',
  banger_take: '#B04A32',
  quote_tweet: '#059669',
  image: '#7C3AED',
  verbatim_quote: '#D97706',
  news_fact: '#6B7280',
  screenshottable: '#DC2626',
  named_person: '#0891B2',
  experimental_idea: '#8B5CF6',
  key_point: '#4B5563',
  link_card: '#9CA3AF',
};

const TYPE_LABELS: Record<AtomType, string> = {
  stat: 'STAT',
  banger_take: 'TAKE',
  quote_tweet: 'QUOTE TWEET',
  image: 'IMAGE',
  verbatim_quote: 'QUOTE',
  news_fact: 'FACT',
  screenshottable: 'SCREENSHOT',
  named_person: 'PERSON',
  experimental_idea: 'WILD CARD',
  key_point: 'KEY POINT',
  link_card: 'LINK',
};

type FilterKey = 'all' | 'stat' | 'banger_take' | 'quote_tweet' | 'image' | 'news_fact';

const FILTER_TABS: { key: FilterKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'stat', label: 'Stats' },
  { key: 'banger_take', label: 'Takes' },
  { key: 'quote_tweet', label: 'Quotes' },
  { key: 'image', label: 'Media' },
  { key: 'news_fact', label: 'Facts' },
];

// ─── Skeleton Card ──────────────────────────────────────────────

function SkeletonCard({ delay }: { delay: number }) {
  return (
    <div
      className="rounded-r-md animate-pulse"
      style={{
        borderLeft: '4px solid #D1D5DB',
        background: 'white',
        border: '1px solid #E2DFDA',
        borderLeftWidth: '4px',
        borderLeftColor: '#D1D5DB',
        borderRadius: '0 6px 6px 0',
        padding: '12px 14px',
        animationDelay: `${delay}ms`,
      }}
      data-testid="skeleton-card"
    >
      <div style={{ display: 'flex', gap: '10px' }}>
        <div style={{ flex: 1 }}>
          <div className="bg-gray-200 rounded" style={{ height: '14px', width: '80%', marginBottom: '8px' }} />
          <div className="bg-gray-200 rounded" style={{ height: '14px', width: '60%', marginBottom: '8px' }} />
          <div className="bg-gray-100 rounded" style={{ height: '11px', width: '40%' }} />
        </div>
        <div className="bg-gray-200 rounded" style={{ width: '18px', height: '18px', flexShrink: 0 }} />
      </div>
    </div>
  );
}

// ─── Elapsed Timer ──────────────────────────────────────────────

function ElapsedTimer() {
  const [elapsed, setElapsed] = useState(0);
  const startRef = useRef(Date.now());

  useEffect(() => {
    const interval = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startRef.current) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  return <span>{elapsed}s</span>;
}

// ─── Check Icon ─────────────────────────────────────────────────

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
      <path d="M2.5 6L5 8.5L9.5 4" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ─── Media Preview Modal ────────────────────────────────────────

function AtomPreviewModal({
  atom,
  onClose,
}: {
  atom: ContentAtom | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!atom) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [atom, onClose]);

  if (!atom) return null;

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        background: 'rgba(0,0,0,0.7)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '40px',
      }}
      data-testid="atom-preview-modal"
    >
      <div onClick={(e) => e.stopPropagation()} style={{ position: 'relative', maxWidth: '90vw' }}>
        <img
          src={atom.media_url}
          alt={atom.content}
          style={{
            maxWidth: '90vw',
            maxHeight: '90vh',
            borderRadius: '8px',
            boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
          }}
        />
        {/* Caption */}
        <div
          style={{
            position: 'absolute',
            bottom: 0,
            left: 0,
            right: 0,
            background: 'linear-gradient(transparent, rgba(0,0,0,0.7))',
            color: 'white',
            padding: '20px 16px 12px',
            borderRadius: '0 0 8px 8px',
            fontSize: '13px',
          }}
        >
          {atom.content}
        </div>
        {/* Close */}
        <button
          onClick={onClose}
          style={{
            position: 'absolute',
            top: '-12px',
            right: '-12px',
            width: '32px',
            height: '32px',
            borderRadius: '50%',
            background: '#2F2C27',
            color: 'white',
            border: 'none',
            fontSize: '16px',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          &times;
        </button>
      </div>
    </div>
  );
}

// ─── Atom Card ──────────────────────────────────────────────────

function AtomCard({
  atom,
  selected,
  onToggle,
  onPreview,
}: {
  atom: ContentAtom;
  selected: boolean;
  onToggle: () => void;
  onPreview: (atom: ContentAtom) => void;
}) {
  const hasMedia = atom.type === 'image' && atom.media_url;
  const color = TYPE_COLORS[atom.type] || '#9CA3AF';

  return (
    <div
      onClick={onToggle}
      style={{
        borderLeft: `4px solid ${color}`,
        background: selected ? '#FDF8F6' : 'white',
        border: '1px solid #E2DFDA',
        borderLeftWidth: '4px',
        borderLeftColor: color,
        borderRadius: '0 6px 6px 0',
        padding: '12px 14px',
        cursor: 'pointer',
        transition: 'background 0.12s, box-shadow 0.12s',
        boxShadow: selected ? '0 1px 3px rgba(0,0,0,0.06)' : 'none',
      }}
      data-testid={`atom-card-${atom.id}`}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
        {/* Content */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: '13px', lineHeight: '1.4', color: '#2F2C27', whiteSpace: 'pre-wrap' }}>
            {atom.type === 'quote_tweet' && atom.quote_author && (
              <span style={{ color: '#059669', fontWeight: 500 }}>@{atom.quote_author} </span>
            )}
            {atom.content}
          </div>

          {/* View on X link for quote tweets */}
          {atom.type === 'quote_tweet' && atom.quote_tweet_url && (
            <a
              href={atom.quote_tweet_url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              style={{ fontSize: '12px', color: '#1d9bf0', textDecoration: 'none', marginTop: '4px', display: 'inline-block' }}
            >
              View on X &rarr;
            </a>
          )}

          {/* 250px media chiclet */}
          {hasMedia && (
            <div
              style={{ marginTop: '8px', cursor: 'zoom-in' }}
              onClick={(e) => {
                e.stopPropagation();
                onPreview(atom);
              }}
            >
              <img
                src={atom.media_url}
                alt={atom.content}
                style={{
                  width: '250px',
                  height: '140px',
                  objectFit: 'cover',
                  borderRadius: '4px',
                  border: '1px solid #E2DFDA',
                }}
              />
            </div>
          )}

          {/* Type + source label */}
          <div style={{ fontSize: '11px', color: '#9E9A94', marginTop: '4px' }}>
            <span style={{ color, fontWeight: 600, textTransform: 'uppercase' as const }}>
              {TYPE_LABELS[atom.type] || atom.type}
            </span>
            <span> &middot; </span>
            <span>{atom.source_label}</span>
          </div>
        </div>

        {/* Checkbox + score */}
        <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: '6px' }}>
          <div
            style={{
              width: '18px',
              height: '18px',
              borderRadius: '4px',
              border: selected ? '2px solid #B04A32' : '2px solid #C9C5C0',
              background: selected ? '#B04A32' : 'transparent',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              transition: 'all 0.12s',
            }}
          >
            {selected && <CheckIcon />}
          </div>
          <span
            style={{
              fontSize: '11px',
              fontWeight: 600,
              width: '24px',
              textAlign: 'right' as const,
              color: atom.virality_score >= 85 ? '#B04A32' : '#9E9A94',
            }}
          >
            {atom.virality_score}
          </span>
        </div>
      </div>
    </div>
  );
}

// ─── Filter Tabs ────────────────────────────────────────────────

function AtomFilterTabs({
  activeFilter,
  onFilter,
  counts,
}: {
  activeFilter: FilterKey;
  onFilter: (key: FilterKey) => void;
  counts: Record<string, number>;
}) {
  return (
    <div
      style={{
        display: 'flex',
        gap: '2px',
        padding: '2px',
        background: '#E2DFDA',
        borderRadius: '6px',
        marginBottom: '12px',
      }}
    >
      {FILTER_TABS.map((f) => (
        <button
          key={f.key}
          onClick={() => onFilter(f.key)}
          style={{
            padding: '5px 12px',
            fontSize: '12px',
            fontWeight: activeFilter === f.key ? 600 : 400,
            color: activeFilter === f.key ? 'white' : '#4A4840',
            background: activeFilter === f.key ? '#2F2C27' : 'transparent',
            border: 'none',
            borderRadius: '4px',
            cursor: 'pointer',
            transition: 'all 0.12s',
          }}
        >
          {f.label}
          {(counts[f.key] || 0) > 0 && (
            <span style={{ marginLeft: '4px', fontSize: '10px', opacity: 0.7 }}>
              {counts[f.key]}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

// ─── Main Component ─────────────────────────────────────────────

export interface AtomSelectorProps {
  threadUrl: string;
  csrfToken: string;
  onGenerated: () => void; // callback when thread generation completes
}

export function XThreadAtomSelector({ threadUrl, csrfToken, onGenerated }: AtomSelectorProps) {
  const [atoms, setAtoms] = useState<ContentAtom[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<FilterKey>('all');
  const [previewAtom, setPreviewAtom] = useState<ContentAtom | null>(null);

  // Loading states
  const [isMining, setIsMining] = useState(true);
  const [miningError, setMiningError] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  const actionUrl = useCallback(
    (action: string) => `${threadUrl.replace('.json', '')}/${action}.json`,
    [threadUrl]
  );

  // ─── Mine atoms on mount ────────────────────────────────────

  const mineAtoms = useCallback(async () => {
    setIsMining(true);
    setMiningError(null);
    try {
      const response = await fetch(actionUrl('mine_atoms'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          Accept: 'application/json',
        },
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to mine atoms');
      }
      const data = await response.json();
      const mined: ContentAtom[] = data.atoms || [];
      setAtoms(mined);

      // Auto-select top atoms (score >= 75, up to 8)
      const autoSelect = new Set<string>();
      for (const atom of mined) {
        if (atom.virality_score >= 75 && autoSelect.size < 8) {
          autoSelect.add(atom.id);
        }
      }
      // Always select link_card
      const linkCard = mined.find((a) => a.type === 'link_card');
      if (linkCard) autoSelect.add(linkCard.id);
      setSelectedIds(autoSelect);
    } catch (err) {
      setMiningError(err instanceof Error ? err.message : 'Mining failed');
    } finally {
      setIsMining(false);
    }
  }, [actionUrl, csrfToken]);

  useEffect(() => {
    mineAtoms();
  }, [mineAtoms]);

  // ─── Generate thread from atoms ─────────────────────────────

  const handleGenerate = useCallback(async () => {
    setIsGenerating(true);
    setGenerateError(null);
    try {
      const selected = atoms.filter((a) => selectedIds.has(a.id));
      const response = await fetch(actionUrl('assemble'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          Accept: 'application/json',
        },
        body: JSON.stringify({ atoms: selected }),
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || 'Assembly failed');
      }
      // Assembly started in background — poll for completion via onGenerated
      onGenerated();
    } catch (err) {
      setGenerateError(err instanceof Error ? err.message : 'Generation failed');
      setIsGenerating(false);
    }
  }, [atoms, selectedIds, actionUrl, csrfToken, onGenerated]);

  // ─── Toggle atom selection ──────────────────────────────────

  const handleToggle = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  // ─── Filtered atoms + counts ────────────────────────────────

  const filteredAtoms = useMemo(
    () => (filter === 'all' ? atoms : atoms.filter((a) => a.type === filter)),
    [atoms, filter]
  );

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: atoms.length };
    for (const a of atoms) {
      c[a.type] = (c[a.type] || 0) + 1;
    }
    return c;
  }, [atoms]);

  const selectedCount = selectedIds.size;

  // ─── Mining state ───────────────────────────────────────────

  if (isMining) {
    return (
      <div style={{ padding: '24px', maxWidth: '680px' }} data-testid="mining-state">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
          <span
            className="animate-spin"
            style={{
              display: 'inline-block',
              width: '18px',
              height: '18px',
              border: '2px solid #C9C5C0',
              borderTopColor: '#2F2C27',
              borderRadius: '50%',
            }}
          />
          <span style={{ fontSize: '14px', color: '#4A4840' }}>
            Mining content atoms from research data...
          </span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {Array.from({ length: 6 }).map((_, i) => (
            <SkeletonCard key={i} delay={i * 80} />
          ))}
        </div>
      </div>
    );
  }

  // ─── Mining error state ─────────────────────────────────────

  if (miningError) {
    return (
      <div style={{ padding: '24px', maxWidth: '680px' }} data-testid="mining-error">
        <div
          style={{
            padding: '16px',
            background: '#FEF2F2',
            border: '1px solid #FECACA',
            borderRadius: '6px',
            marginBottom: '16px',
          }}
        >
          <div style={{ fontSize: '14px', color: '#991B1B', fontWeight: 500 }}>
            Failed to extract content atoms
          </div>
          <div style={{ fontSize: '13px', color: '#7F1D1D', marginTop: '4px' }}>{miningError}</div>
        </div>
        <button
          onClick={mineAtoms}
          style={{
            padding: '8px 16px',
            fontSize: '14px',
            fontWeight: 600,
            color: 'white',
            background: '#2F2C27',
            border: 'none',
            borderRadius: '6px',
            cursor: 'pointer',
          }}
        >
          Retry Mining
        </button>
      </div>
    );
  }

  // ─── Main atom selector ─────────────────────────────────────

  return (
    <div style={{ padding: '24px', maxWidth: '680px' }} data-testid="atom-selector">
      {/* Header */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          marginBottom: '8px',
        }}
      >
        <h3
          style={{
            fontFamily: '"Fraunces", serif',
            fontSize: '16px',
            margin: 0,
            color: '#2F2C27',
            fontWeight: 600,
          }}
        >
          Content Atoms
        </h3>
        <span style={{ fontSize: '12px', color: '#9E9A94' }}>
          {atoms.length} found &middot; {selectedCount} selected
        </span>
      </div>

      {/* Filter tabs */}
      <AtomFilterTabs activeFilter={filter} onFilter={setFilter} counts={counts} />

      {/* Atom list */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        {filteredAtoms.map((atom) => (
          <AtomCard
            key={atom.id}
            atom={atom}
            selected={selectedIds.has(atom.id)}
            onToggle={() => handleToggle(atom.id)}
            onPreview={setPreviewAtom}
          />
        ))}
        {filteredAtoms.length === 0 && (
          <div style={{ padding: '20px', textAlign: 'center', color: '#9E9A94', fontSize: '13px' }}>
            No atoms match this filter.
          </div>
        )}
      </div>

      {/* Generate button — sticky */}
      <div
        style={{
          position: 'sticky',
          bottom: '16px',
          marginTop: '20px',
          padding: '12px',
          background: 'white',
          borderRadius: '8px',
          boxShadow: '0 -4px 12px rgba(0,0,0,0.08)',
        }}
      >
        {generateError && (
          <div
            style={{
              padding: '8px 12px',
              background: '#FEF2F2',
              border: '1px solid #FECACA',
              borderRadius: '4px',
              fontSize: '13px',
              color: '#991B1B',
              marginBottom: '8px',
            }}
          >
            {generateError}
          </div>
        )}

        <button
          onClick={handleGenerate}
          disabled={isGenerating || selectedCount < 3}
          style={{
            width: '100%',
            padding: '12px 20px',
            fontSize: '14px',
            fontWeight: 600,
            color: 'white',
            border: 'none',
            borderRadius: '6px',
            background: isGenerating ? '#6B6355' : selectedCount < 3 ? '#C9C5C0' : '#2F2C27',
            cursor: isGenerating || selectedCount < 3 ? 'not-allowed' : 'pointer',
            transition: 'background 0.15s',
          }}
          data-testid="generate-button"
        >
          {isGenerating ? (
            <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
              <span
                className="animate-spin"
                style={{
                  display: 'inline-block',
                  width: '14px',
                  height: '14px',
                  border: '2px solid rgba(255,255,255,0.3)',
                  borderTopColor: 'white',
                  borderRadius: '50%',
                }}
              />
              Generating thread... <ElapsedTimer />
            </span>
          ) : selectedCount < 3 ? (
            `Select at least 3 atoms (${selectedCount} selected)`
          ) : (
            `Generate Thread from ${selectedCount} atoms`
          )}
        </button>
      </div>

      {/* Media preview modal */}
      <AtomPreviewModal atom={previewAtom} onClose={() => setPreviewAtom(null)} />
    </div>
  );
}
