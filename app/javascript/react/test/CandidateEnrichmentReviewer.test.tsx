import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));
vi.mock('../shared/helpers', async () => {
  const actual = await vi.importActual<typeof import('../shared/helpers')>('../shared/helpers');
  return { ...actual, apiFetch: apiFetchMock };
});

import { CandidateEnrichmentReviewer } from '../CandidateEnrichmentReviewer';
import type { CandidateEnrichmentReviewerProps, EnrichmentRun, CandidateSummary, CandidateDetail } from '../CandidateEnrichmentReviewer';

const mockRun: EnrichmentRun = {
  id: 1,
  status: 'ready_for_review',
  total_count: 3,
  generated_count: 2,
  skipped_count: 1,
  approved_count: 0,
  election_name: 'November 2024',
};

const mockCandidates: CandidateSummary[] = [
  { id: 10, person_name: 'Jane Doe', race_name: 'Mayor', bio_status: 'generated' },
  { id: 20, person_name: 'John Smith', race_name: 'City Council D1', bio_status: 'generated' },
  { id: 30, person_name: 'Pat Lee', race_name: 'DA', bio_status: 'failed' },
];

const mockDetail: CandidateDetail = {
  id: 10,
  person_name: 'Jane Doe',
  race_name: 'Mayor',
  bio_status: 'generated',
  bio: 'Jane Doe is a community leader with 15 years of public service experience.',
  photo_url: null,
  ballotpedia_url: 'https://ballotpedia.org/Jane_Doe',
  campaign_website: 'https://janedoe.com',
  vote_smart_data: {},
  data_sources: {},
  education: [],
  previous_offices: [],
  social_links: {},
};

const defaultProps: CandidateEnrichmentReviewerProps = {
  enrichmentRun: mockRun,
  candidaciesUrl: '/admin/elections/1/enrichment_runs/1/candidacy_enrichments.json',
  statusUrl: '/admin/elections/1/enrichment_runs/1/generation_status.json',
  approveAllUrl: '/admin/elections/1/enrichment_runs/1/approve_all',
  csrfToken: 'test-csrf-token',
};

function applyDefaultMock() {
  apiFetchMock.mockImplementation((url: string) => {
    if (url.includes('/candidacy_enrichments.json') && !url.match(/\/\d+\.json/)) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mockCandidates) });
    }
    if (url.match(/\/candidacy_enrichments\/\d+\.json/)) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mockDetail) });
    }
    if (url.includes('/approve_all')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ total_approved: 2 }) });
    }
    if (url.includes('/approve')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 10, bio_status: 'approved' }) });
    }
    if (url.includes('/generation_status')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'ready_for_review', generated_count: 2, skipped_count: 1, total_count: 3 }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  applyDefaultMock();
});

describe('CandidateEnrichmentReviewer', () => {
  // ── Sidebar rendering ──

  it('renders sidebar with candidate list', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Jane Doe')).toBeInTheDocument();
      expect(screen.getByText('John Smith')).toBeInTheDocument();
      expect(screen.getByText('Pat Lee')).toBeInTheDocument();
    });

    expect(screen.getByText('Mayor')).toBeInTheDocument();
    expect(screen.getByText('November 2024')).toBeInTheDocument();
  });

  it('shows empty state before selecting a candidate', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Jane Doe')).toBeInTheDocument();
    });

    expect(screen.getByText('Select a candidate from the sidebar to review their bio')).toBeInTheDocument();
  });

  // ── Detail panel ──

  it('loads candidate detail on sidebar click', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Jane Doe')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Jane Doe'));

    await waitFor(() => {
      expect(screen.getByDisplayValue(/Jane Doe is a community leader/)).toBeInTheDocument();
    });

    expect(screen.getByText('generated')).toBeInTheDocument();
  });

  it('shows approve button for generated bios', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    await waitFor(() => { expect(screen.getByText('Jane Doe')).toBeInTheDocument(); });
    fireEvent.click(screen.getByText('Jane Doe'));

    await waitFor(() => {
      expect(screen.getByText('Approve')).toBeInTheDocument();
    });
  });

  // ── Approve All ──

  it('shows Approve All button when generated candidates exist', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Approve All (2)')).toBeInTheDocument();
    });
  });

  it('calls approve_all endpoint and updates statuses', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Approve All (2)')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Approve All (2)'));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        defaultProps.approveAllUrl,
        defaultProps.csrfToken,
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  // ── Progress bar ──

  it('shows progress bar during generation', async () => {
    const generatingRun = { ...mockRun, status: 'generating', generated_count: 1, skipped_count: 0 };
    render(<CandidateEnrichmentReviewer {...defaultProps} enrichmentRun={generatingRun} />);

    expect(screen.getByText('Enriching candidates...')).toBeInTheDocument();
    expect(screen.getByText('Generating bios...')).toBeInTheDocument();
  });

  it('does not show progress bar when ready_for_review', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    expect(screen.queryByText('Enriching candidates...')).not.toBeInTheDocument();
    expect(screen.getByText('Review Candidate Bios')).toBeInTheDocument();
  });

  // ── Source data ──

  it('shows source data toggle when detail has links', async () => {
    render(<CandidateEnrichmentReviewer {...defaultProps} />);

    await waitFor(() => { expect(screen.getByText('Jane Doe')).toBeInTheDocument(); });
    fireEvent.click(screen.getByText('Jane Doe'));

    await waitFor(() => {
      expect(screen.getByText('▸ Source Data')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('▸ Source Data'));

    await waitFor(() => {
      expect(screen.getByText('https://ballotpedia.org/Jane_Doe')).toBeInTheDocument();
      expect(screen.getByText('https://janedoe.com')).toBeInTheDocument();
    });
  });
});
