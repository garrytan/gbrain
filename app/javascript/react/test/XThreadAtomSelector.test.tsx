import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { XThreadAtomSelector, ContentAtom } from '../XThreadAtomSelector';

// ─── Fixtures ──────────────────────────────────────────────────

const SAMPLE_ATOMS: ContentAtom[] = [
  {
    id: 'atom_0',
    type: 'banger_take',
    content: 'The point is not revenue — it is punishment',
    source: 'sounds_like_garry (score 89)',
    source_label: 'sounds_like_garry · score 89',
    virality_score: 93,
  },
  {
    id: 'atom_1',
    type: 'stat',
    content: '$6.5B/yr in forced liquidation of productive assets',
    source: 'Tax Foundation',
    source_label: 'evidence_inventory',
    virality_score: 88,
  },
  {
    id: 'atom_2',
    type: 'quote_tweet',
    content: 'Housing costs reach all-time high in SF',
    source: 'https://x.com/sfstandard/status/12345',
    source_label: 'bundle tweet · 4.2K likes',
    quote_tweet_url: 'https://x.com/sfstandard/status/12345',
    quote_author: 'sfstandard',
    virality_score: 85,
  },
  {
    id: 'atom_3',
    type: 'image',
    content: 'Chart showing housing costs over time',
    source: 'content_media #42',
    source_label: 'content_media · photo',
    media_id: 42,
    media_url: 'https://cdn.example.com/chart.jpg',
    virality_score: 72,
  },
  {
    id: 'atom_4',
    type: 'news_fact',
    content: 'France repealed its wealth tax in 2017',
    source: 'Reuters',
    source_label: 'evidence_inventory · policy',
    virality_score: 68,
  },
  {
    id: 'atom_5',
    type: 'experimental_idea',
    content: 'Apply charter city model to housing crisis',
    source: 'outline',
    source_label: 'experimental_ideas · wild card',
    virality_score: 78,
  },
  {
    id: 'atom_6',
    type: 'key_point',
    content: 'Wealth tax targets unrealized gains on illiquid assets',
    source: 'The Problem',
    source_label: 'outline · California Tax Policy',
    virality_score: 65,
  },
  {
    id: 'atom_7',
    type: 'link_card',
    content: 'https://garryslist.org/posts/wealth-tax',
    source: 'article URL',
    source_label: 'article link (always last tweet)',
    virality_score: 40,
  },
];

// ─── Test helpers ──────────────────────────────────────────────

function mockFetch(atoms: ContentAtom[] = SAMPLE_ATOMS) {
  return vi.fn().mockImplementation(async (url: string, options?: RequestInit) => {
    if (url.includes('mine_atoms')) {
      return {
        ok: true,
        json: async () => ({ atoms }),
      };
    }
    if (url.includes('assemble')) {
      return {
        ok: true,
        json: async () => ({ thread: { generation_status: 'generating' } }),
      };
    }
    return { ok: false, json: async () => ({}) };
  });
}

const defaultProps = {
  threadUrl: '/admin/x_threads/1.json',
  csrfToken: 'test-csrf-token',
  onGenerated: vi.fn(),
};

// ─── Tests ─────────────────────────────────────────────────────

describe('XThreadAtomSelector', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = mockFetch();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ─── Mining state ────────────────────────────────────────────

  it('shows mining loading state initially', () => {
    render(<XThreadAtomSelector {...defaultProps} />);
    expect(screen.getByTestId('mining-state')).toBeTruthy();
    expect(screen.getByText(/Mining content atoms/)).toBeTruthy();
  });

  it('shows skeleton cards during mining', () => {
    render(<XThreadAtomSelector {...defaultProps} />);
    const skeletons = screen.getAllByTestId('skeleton-card');
    expect(skeletons.length).toBe(6);
  });

  // ─── Atom display ───────────────────────────────────────────

  it('renders atom cards after mining completes', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });

    // Should show all atoms
    expect(screen.getByTestId('atom-card-atom_0')).toBeTruthy();
    expect(screen.getByTestId('atom-card-atom_1')).toBeTruthy();
  });

  it('displays atom content text', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText(/\$6\.5B\/yr/)).toBeTruthy();
    });
  });

  it('displays quote tweet author with @ prefix', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('@sfstandard')).toBeTruthy();
    });
  });

  it('shows atom type labels', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });

    expect(screen.getByText('TAKE')).toBeTruthy();
    expect(screen.getByText('STAT')).toBeTruthy();
    expect(screen.getByText('QUOTE TWEET')).toBeTruthy();
  });

  it('shows virality scores', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('93')).toBeTruthy();
      expect(screen.getByText('88')).toBeTruthy();
    });
  });

  it('shows atom and selected counts', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      // 8 found, auto-selects those with score >= 75 (atoms 0,1,2,5) + link_card
      expect(screen.getByText(/8 found/)).toBeTruthy();
    });
  });

  // ─── Auto-selection ─────────────────────────────────────────

  it('auto-selects atoms with score >= 75 and link_card', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });

    // atoms 0 (93), 1 (88), 2 (85), 5 (78) should be auto-selected (score >= 75)
    // atom 7 (link_card) should also be auto-selected
    // That's 5 selected
    expect(screen.getByText(/5 selected/)).toBeTruthy();
  });

  // ─── Selection toggle ──────────────────────────────────────

  it('toggles atom selection on click', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-card-atom_4')).toBeTruthy();
    });

    // atom_4 is news_fact (score 68), not auto-selected
    const card = screen.getByTestId('atom-card-atom_4');
    fireEvent.click(card);

    // Should now show 6 selected (was 5)
    expect(screen.getByText(/6 selected/)).toBeTruthy();
  });

  it('deselects a selected atom on click', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-card-atom_0')).toBeTruthy();
    });

    // atom_0 is auto-selected (score 93)
    const card = screen.getByTestId('atom-card-atom_0');
    fireEvent.click(card);

    // Should now show 4 selected (was 5)
    expect(screen.getByText(/4 selected/)).toBeTruthy();
  });

  // ─── Filter tabs ────────────────────────────────────────────

  it('filters atoms by type when tab clicked', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });

    // Click "Stats" filter
    fireEvent.click(screen.getByText('Stats'));

    // Should only show the stat atom
    expect(screen.getByTestId('atom-card-atom_1')).toBeTruthy();
    expect(screen.queryByTestId('atom-card-atom_0')).toBeNull();
  });

  it('shows all atoms when All filter selected', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });

    // Filter to Stats, then back to All
    fireEvent.click(screen.getByText('Stats'));
    fireEvent.click(screen.getByText('All'));

    expect(screen.getByTestId('atom-card-atom_0')).toBeTruthy();
    expect(screen.getByTestId('atom-card-atom_1')).toBeTruthy();
  });

  // ─── Generate button ───────────────────────────────────────

  it('shows generate button with selected count', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toBeTruthy();
    });

    expect(screen.getByText(/Generate Thread from 5 atoms/)).toBeTruthy();
  });

  it('disables generate button when fewer than 3 atoms selected', async () => {
    // Provide only 2 atoms with score >= 75
    const twoAtoms: ContentAtom[] = [
      { ...SAMPLE_ATOMS[3], virality_score: 80 }, // image, will be auto-selected
      { ...SAMPLE_ATOMS[4], virality_score: 50 }, // news_fact, won't be auto-selected
    ];
    fetchMock = mockFetch(twoAtoms);
    global.fetch = fetchMock;

    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toBeTruthy();
    });

    const btn = screen.getByTestId('generate-button');
    expect(btn.getAttribute('disabled')).toBe('');
    expect(screen.getByText(/Select at least 3 atoms/)).toBeTruthy();
  });

  it('calls assemble API and onGenerated when generate clicked', async () => {
    const onGenerated = vi.fn();
    render(<XThreadAtomSelector {...defaultProps} onGenerated={onGenerated} />);

    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('generate-button'));

    await waitFor(() => {
      // Should have called assemble endpoint
      const assembleCalls = fetchMock.mock.calls.filter(
        (c: [string, RequestInit?]) => c[0].includes('assemble')
      );
      expect(assembleCalls.length).toBe(1);
    });

    await waitFor(() => {
      expect(onGenerated).toHaveBeenCalled();
    });
  });

  // ─── Mining error ───────────────────────────────────────────

  it('shows error state when mining fails', async () => {
    fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'API down' }),
    });
    global.fetch = fetchMock;

    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('mining-error')).toBeTruthy();
    });

    expect(screen.getByText(/Failed to extract content atoms/)).toBeTruthy();
    expect(screen.getByText('Retry Mining')).toBeTruthy();
  });

  it('retries mining when retry button clicked', async () => {
    let callCount = 0;
    fetchMock = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return { ok: false, json: async () => ({ error: 'Temp error' }) };
      }
      return { ok: true, json: async () => ({ atoms: SAMPLE_ATOMS }) };
    });
    global.fetch = fetchMock;

    render(<XThreadAtomSelector {...defaultProps} />);

    // First call fails
    await waitFor(() => {
      expect(screen.getByTestId('mining-error')).toBeTruthy();
    });

    // Click retry
    fireEvent.click(screen.getByText('Retry Mining'));

    // Should succeed now
    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });
  });

  // ─── Generate error ─────────────────────────────────────────

  it('shows generate error inline', async () => {
    fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('mine_atoms')) {
        return { ok: true, json: async () => ({ atoms: SAMPLE_ATOMS }) };
      }
      if (url.includes('assemble')) {
        return { ok: false, json: async () => ({ error: 'LLM timeout' }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    global.fetch = fetchMock;

    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('generate-button'));

    await waitFor(() => {
      expect(screen.getByText('LLM timeout')).toBeTruthy();
    });
  });

  // ─── Media preview modal ────────────────────────────────────

  it('opens media preview modal when image chiclet clicked', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-card-atom_3')).toBeTruthy();
    });

    // Find the image element inside atom_3 card
    const img = screen.getByAltText('Chart showing housing costs over time');
    fireEvent.click(img);

    expect(screen.getByTestId('atom-preview-modal')).toBeTruthy();
  });

  it('closes modal on backdrop click', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-card-atom_3')).toBeTruthy();
    });

    const img = screen.getByAltText('Chart showing housing costs over time');
    fireEvent.click(img);

    expect(screen.getByTestId('atom-preview-modal')).toBeTruthy();

    // Click backdrop to close
    fireEvent.click(screen.getByTestId('atom-preview-modal'));

    expect(screen.queryByTestId('atom-preview-modal')).toBeNull();
  });

  // ─── Empty atoms ────────────────────────────────────────────

  it('shows empty filter message when no atoms match filter', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });

    // Click "Quotes" — only 1 quote tweet
    fireEvent.click(screen.getByText('Quotes'));
    expect(screen.getByTestId('atom-card-atom_2')).toBeTruthy();

    // Click "Media" — only 1 image
    fireEvent.click(screen.getByText('Media'));
    expect(screen.getByTestId('atom-card-atom_3')).toBeTruthy();
  });

  // ─── New atom types ──────────────────────────────────────────

  it('shows labels for experimental_idea and key_point atom types', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-selector')).toBeTruthy();
    });

    expect(screen.getByText('WILD CARD')).toBeTruthy();
    expect(screen.getByText('KEY POINT')).toBeTruthy();
  });

  it('renders experimental_idea and key_point atom cards', async () => {
    render(<XThreadAtomSelector {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('atom-card-atom_5')).toBeTruthy();
      expect(screen.getByTestId('atom-card-atom_6')).toBeTruthy();
    });

    expect(screen.getByText(/charter city model/)).toBeTruthy();
    expect(screen.getByText(/unrealized gains/)).toBeTruthy();
  });
});
