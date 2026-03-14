import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useAdjacentPreFetch } from '../membership_reviewer/useAdjacentPreFetch';
import type { MembershipData } from '../membership_reviewer/ReviewerTypes';

const mockDetail = (id: number): MembershipData => ({
  id,
  user: { id: id * 10, name: `User ${id}`, email: `user${id}@example.com`, location: 'SF' },
  status: 'applied',
  membership_version: 2,
} as MembershipData);

const listItems = [
  { id: 1 },
  { id: 2 },
  { id: 3 },
];

describe('useAdjacentPreFetch', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockImplementation((url: string) => {
      const idMatch = url.match(/\/(\d+)\//);
      const id = idMatch ? Number(idMatch[1]) : 0;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(mockDetail(id)),
      });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches adjacent items after detail loads', async () => {
    const { result } = renderHook(() =>
      useAdjacentPreFetch(listItems, 2, mockDetail(2), '/admin/memberships/:id/review_detail.json', 'csrf-token')
    );

    await waitFor(() => {
      // Should have fetched items 1 and 3 (adjacent to selected item 2)
      const fetchedUrls = fetchMock.mock.calls.map((c: any[]) => c[0]);
      expect(fetchedUrls).toContain('/admin/memberships/1/review_detail.json');
      expect(fetchedUrls).toContain('/admin/memberships/3/review_detail.json');
    });
  });

  it('returns empty cache when detail is null', () => {
    const { result } = renderHook(() =>
      useAdjacentPreFetch(listItems, 2, null, '/admin/memberships/:id/review_detail.json', 'csrf-token')
    );

    expect(result.current.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('only fetches next when at start of list', async () => {
    renderHook(() =>
      useAdjacentPreFetch(listItems, 1, mockDetail(1), '/admin/memberships/:id/review_detail.json', 'csrf-token')
    );

    await waitFor(() => {
      const fetchedUrls = fetchMock.mock.calls.map((c: any[]) => c[0]);
      expect(fetchedUrls).toContain('/admin/memberships/2/review_detail.json');
      expect(fetchedUrls).not.toContain('/admin/memberships/0/review_detail.json');
    });
  });

  it('only fetches prev when at end of list', async () => {
    renderHook(() =>
      useAdjacentPreFetch(listItems, 3, mockDetail(3), '/admin/memberships/:id/review_detail.json', 'csrf-token')
    );

    await waitFor(() => {
      const fetchedUrls = fetchMock.mock.calls.map((c: any[]) => c[0]);
      expect(fetchedUrls).toContain('/admin/memberships/2/review_detail.json');
      expect(fetchedUrls).not.toContain('/admin/memberships/4/review_detail.json');
    });
  });
});
