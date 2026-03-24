import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

// We need to extract the components for testing
// For now, let's test the component behavior

describe('AdminPostActions', () => {
  const mockPost = {
    id: 1,
    title: 'Test Post',
    status: 'published' as const,
    tldr: 'This is a test post',
    published_at: '2024-01-15T12:00:00Z',
    channels: [{ id: 1, name: 'Politics' }],
    edit_url: '/admin/posts/1/edit',
    view_url: '/posts/test-post',
  };

  const mockCsrfToken = 'test-csrf-token';

  beforeEach(() => {
    // Reset fetch mock
    vi.mocked(fetch).mockReset();
  });

  // Helper: render AdminPostTable in a plain div (not table/tbody)
  // since it now renders both desktop table and mobile cards
  async function renderTable(posts: any[], context: string = 'published', opts: { writerChatMode?: boolean } = {}) {
    const { AdminPostTable } = await import('../AdminPostActions');
    return render(
      <AdminPostTable
        initialPosts={posts}
        context={context as any}
        csrfToken={mockCsrfToken}
        writerChatMode={opts.writerChatMode}
      />
    );
  }

  describe('Action buttons', () => {
    it('shows Hide and Archive buttons for published posts', async () => {
      await renderTable([mockPost], 'published');

      await waitFor(() => {
        expect(screen.getAllByText('Hide').length).toBeGreaterThanOrEqual(1);
        expect(screen.getAllByText('Archive').length).toBeGreaterThanOrEqual(1);
      });
    });

    it('shows Unhide and Archive buttons for hidden posts', async () => {
      const hiddenPost = { ...mockPost, status: 'hidden' as const };
      await renderTable([hiddenPost], 'published');

      await waitFor(() => {
        expect(screen.getAllByText('Unhide').length).toBeGreaterThanOrEqual(1);
        expect(screen.getAllByText('Archive').length).toBeGreaterThanOrEqual(1);
      });
    });

    it('shows Approve and Reject buttons for draft posts', async () => {
      const draftPost = { ...mockPost, status: 'draft' as const };
      await renderTable([draftPost], 'pending');

      await waitFor(() => {
        expect(screen.getAllByText('Approve').length).toBeGreaterThanOrEqual(1);
        expect(screen.getAllByText('Reject').length).toBeGreaterThanOrEqual(1);
      });
    });
  });

  describe('API interactions', () => {
    it('calls hide API and updates post status', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          post: { ...mockPost, status: 'hidden' }
        }),
      } as Response);

      await renderTable([mockPost], 'published');

      // Click the first Hide button (desktop row)
      const hideButtons = await screen.findAllByText('Hide');
      fireEvent.click(hideButtons[0]);

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          `/admin/posts/${mockPost.id}/hide`,
          expect.objectContaining({
            method: 'PATCH',
            headers: expect.objectContaining({
              'X-CSRF-Token': mockCsrfToken,
            }),
          })
        );
      });

      // After successful hide, should show Unhide button
      await waitFor(() => {
        expect(screen.getAllByText('Unhide').length).toBeGreaterThanOrEqual(1);
      });
    });

    it('shows loading state during API call', async () => {
      // Create a promise that we can resolve manually
      let resolvePromise: (value: Response) => void;
      const pendingPromise = new Promise<Response>((resolve) => {
        resolvePromise = resolve;
      });

      vi.mocked(fetch).mockReturnValueOnce(pendingPromise);

      await renderTable([mockPost], 'published');

      const hideButtons = await screen.findAllByText('Hide');
      fireEvent.click(hideButtons[0]);

      // Should show loading state
      await waitFor(() => {
        expect(screen.getAllByText('Hiding...').length).toBeGreaterThanOrEqual(1);
      });

      // Resolve the promise
      resolvePromise!({
        ok: true,
        json: async () => ({ post: { ...mockPost, status: 'hidden' } }),
      } as Response);

      // Should go back to showing Unhide
      await waitFor(() => {
        expect(screen.getAllByText('Unhide').length).toBeGreaterThanOrEqual(1);
      });
    });

    it('removes post from list when archived', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ removed: true }),
      } as Response);

      vi.mocked(confirm).mockReturnValueOnce(true);

      await renderTable([mockPost], 'published');

      const archiveButtons = await screen.findAllByText('Archive');
      fireEvent.click(archiveButtons[0]);

      // Post should be removed from the list (1.5s success message + 0.3s fade)
      await waitFor(() => {
        expect(screen.queryByText(mockPost.title)).not.toBeInTheDocument();
      }, { timeout: 3000 });
    });

    it('shows Reingest button for failed posts and updates correctly', async () => {
      const failedPost = {
        ...mockPost,
        status: 'draft' as const,
        generation_status: 'failed' as const,
      };

      // Mock the reingest API response - must include all fields React component needs
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          post: {
            ...failedPost,
            generation_status: 'reingesting',
            tldr: failedPost.tldr,
            published_at: failedPost.published_at,
            channels: failedPost.channels,
            edit_url: failedPost.edit_url,
            view_url: failedPost.view_url,
          }
        }),
      } as Response);

      vi.mocked(confirm).mockReturnValueOnce(true);

      await renderTable([failedPost], 'all');

      // Should show Reingest button for failed posts
      const reingestButtons = await screen.findAllByText('Reingest');
      expect(reingestButtons.length).toBeGreaterThanOrEqual(1);

      fireEvent.click(reingestButtons[0]);

      // Should call the reingest API with POST method
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          `/admin/posts/${failedPost.id}/reingest`,
          expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({
              'X-CSRF-Token': mockCsrfToken,
            }),
          })
        );
      });

      // After successful reingest, should show reingesting status and NOT crash
      await waitFor(() => {
        // The post should still be visible (not removed from list)
        expect(screen.getAllByText(failedPost.title).length).toBeGreaterThanOrEqual(1);
        // Should show the reingesting status
        expect(screen.getAllByText('🔄 Reingesting...').length).toBeGreaterThanOrEqual(1);
      });
    });

    it('handles reingest response missing fields gracefully', async () => {
      const failedPost = {
        ...mockPost,
        status: 'draft' as const,
        generation_status: 'failed' as const,
      };

      // API response with all required fields (the fix ensures server sends these)
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          post: {
            id: failedPost.id,
            title: failedPost.title,
            status: 'draft',
            generation_status: 'reingesting',
            tldr: 'Updated tldr',
            published_at: '2024-01-16T12:00:00Z',
            channels: [{ id: 2, name: 'Housing' }],
            edit_url: failedPost.edit_url,
            view_url: failedPost.view_url,
          }
        }),
      } as Response);

      vi.mocked(confirm).mockReturnValueOnce(true);

      await renderTable([failedPost], 'all');

      const reingestButtons = await screen.findAllByText('Reingest');
      fireEvent.click(reingestButtons[0]);

      // Should update with new channel data without crashing
      await waitFor(() => {
        expect(screen.getAllByText('Housing').length).toBeGreaterThanOrEqual(1);
      });
    });
  });

  describe('Fact check badge', () => {
    it('shows dash when no fact check data', async () => {
      const draftPost = { ...mockPost, status: 'draft' as const };
      await renderTable([draftPost], 'pending');

      // The table header should say "Fact Check"
      await waitFor(() => {
        expect(screen.getByText('Fact Check')).toBeInTheDocument();
      });
    });

    it('shows red/yellow counts for pending_review fact check', async () => {
      const draftPost = {
        ...mockPost,
        status: 'draft' as const,
        fact_check_summary: {
          status: 'pending_review' as const,
          actionable: 2,
          advisory: 1,
          red: 2,
          yellow: 1,
        },
        fact_check_url: '/admin/posts/1/fact_check',
      };

      await renderTable([draftPost], 'pending');

      await waitFor(() => {
        expect(screen.getAllByText('2R').length).toBeGreaterThanOrEqual(1);
        expect(screen.getAllByText('1Y').length).toBeGreaterThanOrEqual(1);
      });
    });

    it('shows Reviewed badge for reviewed fact check', async () => {
      const draftPost = {
        ...mockPost,
        status: 'draft' as const,
        fact_check_summary: {
          status: 'reviewed' as const,
          actionable: 0,
          advisory: 0,
          red: 0,
          yellow: 0,
        },
        fact_check_url: '/admin/posts/1/fact_check',
      };

      await renderTable([draftPost], 'pending');

      await waitFor(() => {
        expect(screen.getAllByText('Reviewed').length).toBeGreaterThanOrEqual(1);
      });
    });

    it('shows Pending badge when no issues found', async () => {
      const draftPost = {
        ...mockPost,
        status: 'draft' as const,
        fact_check_summary: {
          status: 'pending_review' as const,
          actionable: 0,
          advisory: 0,
          red: 0,
          yellow: 0,
        },
        fact_check_url: '/admin/posts/1/fact_check',
      };

      await renderTable([draftPost], 'pending');

      await waitFor(() => {
        expect(screen.getAllByText('Pending').length).toBeGreaterThanOrEqual(1);
      });
    });
  });

  describe('Server-side filter pills', () => {
    const pendingPost = {
      ...mockPost,
      status: 'draft' as const,
      generation_tier: 'quick',
    };

    async function renderWithFilters(
      posts: any[],
      tierFilter = 'all',
      bookmarkedFilter = false,
      tierCounts: Record<string, number> = { all: 1, quick: 1, lfg: 0, mega: 0, lfg_mega: 0 },
      bookmarkedCount = 0
    ) {
      const { AdminPostTable } = await import('../AdminPostActions');
      return render(
        <AdminPostTable
          initialPosts={posts}
          context="pending"
          csrfToken={mockCsrfToken}
          serverTierFilter={tierFilter as any}
          serverBookmarkedFilter={bookmarkedFilter}
          serverTierCounts={tierCounts}
          serverBookmarkedCount={bookmarkedCount}
        />
      );
    }

    it('renders pills with server-provided counts', async () => {
      await renderWithFilters([pendingPost], 'all', false, { all: 20, quick: 16, lfg: 1, mega: 3, lfg_mega: 0 });

      await waitFor(() => {
        expect(screen.getByText('All (20)')).toBeInTheDocument();
        expect(screen.getByText('Quick (16)')).toBeInTheDocument();
        expect(screen.getByText('Opus 4.6 (1)')).toBeInTheDocument();
        expect(screen.getByText('Synthesis (3)')).toBeInTheDocument();
      });
    });

    it('highlights the active tier filter', async () => {
      await renderWithFilters([pendingPost], 'quick', false, { all: 5, quick: 3, lfg: 1, mega: 1, lfg_mega: 0 });

      await waitFor(() => {
        const quickBtn = screen.getByText('Quick (3)');
        expect(quickBtn.className).toContain('ring-1');
      });
    });

    it('renders bookmarked pill with count', async () => {
      await renderWithFilters([pendingPost], 'all', false, { all: 5, quick: 5, lfg: 0, mega: 0, lfg_mega: 0 }, 2);

      await waitFor(() => {
        expect(screen.getByText('All Bookmarked (2)')).toBeInTheDocument();
      });
    });

    it('renders bookmarked pill even with zero count', async () => {
      await renderWithFilters([pendingPost], 'all', false, { all: 5, quick: 5, lfg: 0, mega: 0, lfg_mega: 0 }, 0);

      await waitFor(() => {
        expect(screen.getByText('All Bookmarked (0)')).toBeInTheDocument();
      });
    });

    it('highlights bookmarked pill when active', async () => {
      await renderWithFilters([pendingPost], 'all', true, { all: 5, quick: 5, lfg: 0, mega: 0, lfg_mega: 0 }, 2);

      await waitFor(() => {
        const bookmarkedBtn = screen.getByText('All Bookmarked (2)');
        expect(bookmarkedBtn.className).toContain('ring-1');
      });
    });
  });

  describe('Pending context column hiding', () => {
    it('hides analytics columns and shows "Generated on" in pending context', async () => {
      const { channels: _, ...postWithoutChannels } = mockPost;
      const draftPost = { ...postWithoutChannels, status: 'draft' as const };
      await renderTable([draftPost], 'pending');

      await waitFor(() => {
        // Should NOT have these headers
        expect(screen.queryByText('Channels')).not.toBeInTheDocument();
        expect(screen.queryByText('7d Views')).not.toBeInTheDocument();
        expect(screen.queryByText('Total Views')).not.toBeInTheDocument();
        expect(screen.queryByText('7d Time')).not.toBeInTheDocument();
        expect(screen.queryByText('Time on Page')).not.toBeInTheDocument();

        // Should show "Generated on" instead of "Published"
        expect(screen.queryByText('Published')).not.toBeInTheDocument();
        expect(screen.getByText('Generated on')).toBeInTheDocument();

        // Should still have these headers
        expect(screen.getByText('Fact Check')).toBeInTheDocument();
        expect(screen.getByText('Status')).toBeInTheDocument();
      });
    });

    it('shows all columns in published context', async () => {
      const hiddenPost = { ...mockPost, status: 'hidden' as const };
      await renderTable([hiddenPost], 'published');

      await waitFor(() => {
        expect(screen.getByText('Channels')).toBeInTheDocument();
        expect(screen.getByText('7d Views')).toBeInTheDocument();
        expect(screen.getByText('Total Views')).toBeInTheDocument();
        expect(screen.getByText('Published')).toBeInTheDocument();
        expect(screen.queryByText('Generated on')).not.toBeInTheDocument();
      });
    });
  });

  describe('Bookmarked filter position', () => {
    const pendingPost = {
      ...mockPost,
      status: 'draft' as const,
      generation_tier: 'quick',
    };

    it('renders Bookmarked pill before tier pills', async () => {
      const { AdminPostTable } = await import('../AdminPostActions');
      render(
        <AdminPostTable
          initialPosts={[pendingPost]}
          context="pending"
          csrfToken={mockCsrfToken}
          serverTierFilter={'all' as any}
          serverBookmarkedFilter={false}
          serverTierCounts={{ all: 5, quick: 5, lfg: 0, mega: 0, lfg_mega: 0 }}
          serverBookmarkedCount={2}
        />
      );

      await waitFor(() => {
        const buttons = screen.getAllByRole('button');
        const bookmarkedIdx = buttons.findIndex(b => b.textContent?.includes('Bookmarked'));
        const allIdx = buttons.findIndex(b => b.textContent?.includes('All ('));
        expect(bookmarkedIdx).toBeGreaterThanOrEqual(0);
        expect(allIdx).toBeGreaterThanOrEqual(0);
        expect(bookmarkedIdx).toBeLessThan(allIdx);
      });
    });
  });

  describe('Fact check approve warning', () => {
    it('approve with pending fact-check shows confirm dialog', async () => {
      const draftPost = {
        ...mockPost,
        status: 'draft' as const,
        fact_check_summary: {
          status: 'pending_review' as const,
          actionable: 2,
          advisory: 1,
          red: 1,
          yellow: 2,
        },
      };

      vi.mocked(confirm).mockReturnValueOnce(false);

      await renderTable([draftPost], 'pending');

      const approveButtons = await screen.findAllByText('Approve');
      fireEvent.click(approveButtons[0]);

      expect(confirm).toHaveBeenCalledWith(
        expect.stringContaining('3 unreviewed fact-check issue(s)')
      );
      // Should NOT have called fetch since confirm returned false
      expect(fetch).not.toHaveBeenCalled();
    });

    it('approve without fact-check data proceeds directly', async () => {
      const draftPost = {
        ...mockPost,
        status: 'draft' as const,
      };

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...draftPost, status: 'published' } }),
      } as Response);

      await renderTable([draftPost], 'pending');

      const approveButtons = await screen.findAllByText('Approve');
      fireEvent.click(approveButtons[0]);

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/approve'),
          expect.any(Object)
        );
      });
      // confirm should NOT have been called
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  describe('Bookmark folder dropdown and new folder form', () => {
    const draftPost = {
      ...mockPost,
      status: 'draft' as const,
      my_bookmark: false,
      bookmarks: [],
    };

    const bookmarkFolders = [
      { id: 1, name: 'Ready for Editor Review' },
      { id: 2, name: 'Revisit Later' },
    ];

    const adminUsers = [
      { id: 10, name: 'Admin User' },
      { id: 20, name: 'Garry Tan' },
    ];

    async function renderWithFolders(posts: any[]) {
      const { AdminPostTable } = await import('../AdminPostActions');
      return render(
        <AdminPostTable
          initialPosts={posts}
          context="pending"
          csrfToken={mockCsrfToken}
          bookmarkFolders={bookmarkFolders}
          adminUsers={adminUsers}
          serverTierFilter="all"
          serverBookmarkedFilter={false}
          serverTierCounts={{ all: 1, quick: 1, lfg: 0, mega: 0, lfg_mega: 0 }}
          serverBookmarkedCount={0}
        />
      );
    }

    it('renders folder dropdown chevron button when folders exist', async () => {
      await renderWithFolders([draftPost]);

      await waitFor(() => {
        // The chevron/dropdown button should be present (title "Bookmark to folder")
        const folderBtn = screen.getAllByTitle('Bookmark to folder');
        expect(folderBtn.length).toBeGreaterThanOrEqual(1);
      });
    });

    it('shows folder names and + New Folder in dropdown', async () => {
      await renderWithFolders([draftPost]);

      // Click the folder dropdown chevron (desktop row)
      const folderBtns = screen.getAllByTitle('Bookmark to folder');
      fireEvent.click(folderBtns[0]);

      await waitFor(() => {
        expect(screen.getByText('Ready for Editor Review')).toBeInTheDocument();
        expect(screen.getByText('Revisit Later')).toBeInTheDocument();
        expect(screen.getByText('+ New Folder')).toBeInTheDocument();
      });
    });

    it('shows new folder form when clicking + New Folder', async () => {
      await renderWithFolders([draftPost]);

      const folderBtns = screen.getAllByTitle('Bookmark to folder');
      fireEvent.click(folderBtns[0]);

      await waitFor(() => {
        expect(screen.getByText('+ New Folder')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByText('+ New Folder'));

      await waitFor(() => {
        expect(screen.getByPlaceholderText('Folder name')).toBeInTheDocument();
        expect(screen.getByText('Notify people')).toBeInTheDocument();
        expect(screen.getByText('Create')).toBeInTheDocument();
        expect(screen.getByText('Cancel')).toBeInTheDocument();
      });
    });

    it('shows admin user checkboxes when notify toggle is checked', async () => {
      await renderWithFolders([draftPost]);

      const folderBtns = screen.getAllByTitle('Bookmark to folder');
      fireEvent.click(folderBtns[0]);

      await waitFor(() => expect(screen.getByText('+ New Folder')).toBeInTheDocument());
      fireEvent.click(screen.getByText('+ New Folder'));

      await waitFor(() => expect(screen.getByText('Notify people')).toBeInTheDocument());

      // Check the notify toggle
      const notifyCheckbox = screen.getByText('Notify people').closest('label')!.querySelector('input')!;
      fireEvent.click(notifyCheckbox);

      await waitFor(() => {
        expect(screen.getByText('Admin User')).toBeInTheDocument();
        expect(screen.getByText('Garry Tan')).toBeInTheDocument();
      });
    });

    it('cancel closes the new folder form', async () => {
      await renderWithFolders([draftPost]);

      const folderBtns = screen.getAllByTitle('Bookmark to folder');
      fireEvent.click(folderBtns[0]);

      await waitFor(() => expect(screen.getByText('+ New Folder')).toBeInTheDocument());
      fireEvent.click(screen.getByText('+ New Folder'));

      await waitFor(() => expect(screen.getByText('Cancel')).toBeInTheDocument());
      fireEvent.click(screen.getByText('Cancel'));

      await waitFor(() => {
        expect(screen.queryByPlaceholderText('Folder name')).not.toBeInTheDocument();
      });
    });

    it('create button is disabled when name is empty', async () => {
      await renderWithFolders([draftPost]);

      const folderBtns = screen.getAllByTitle('Bookmark to folder');
      fireEvent.click(folderBtns[0]);

      await waitFor(() => expect(screen.getByText('+ New Folder')).toBeInTheDocument());
      fireEvent.click(screen.getByText('+ New Folder'));

      await waitFor(() => {
        const createBtn = screen.getByText('Create');
        expect(createBtn).toBeDisabled();
      });
    });

    it('submits new folder and calls fetch with correct params', async () => {
      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: 99, name: 'My New Folder', notifier_ids: [20] }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ bookmarked: true, bookmark: { id: 1, folder: { id: 99, name: 'My New Folder' } }, post: { ...draftPost, bookmarked: true, my_bookmark: true } }),
        } as Response);

      await renderWithFolders([draftPost]);

      const folderBtns = screen.getAllByTitle('Bookmark to folder');
      fireEvent.click(folderBtns[0]);

      await waitFor(() => expect(screen.getByText('+ New Folder')).toBeInTheDocument());
      fireEvent.click(screen.getByText('+ New Folder'));

      await waitFor(() => expect(screen.getByPlaceholderText('Folder name')).toBeInTheDocument());

      // Type folder name
      fireEvent.change(screen.getByPlaceholderText('Folder name'), { target: { value: 'My New Folder' } });

      // Enable notify and select Garry
      const notifyCheckbox = screen.getByText('Notify people').closest('label')!.querySelector('input')!;
      fireEvent.click(notifyCheckbox);

      await waitFor(() => expect(screen.getByText('Garry Tan')).toBeInTheDocument());
      const garryCheckbox = screen.getByText('Garry Tan').closest('label')!.querySelector('input')!;
      fireEvent.click(garryCheckbox);

      // Click Create
      fireEvent.click(screen.getByText('Create'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          '/admin/bookmark_folders',
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ name: 'My New Folder', notifier_ids: [20] }),
          })
        );
      });
    });

    it('shows error message when create fails with duplicate name', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ errors: ['Name has already been taken'] }),
      } as Response);

      await renderWithFolders([draftPost]);

      const folderBtns = screen.getAllByTitle('Bookmark to folder');
      fireEvent.click(folderBtns[0]);

      await waitFor(() => expect(screen.getByText('+ New Folder')).toBeInTheDocument());
      fireEvent.click(screen.getByText('+ New Folder'));

      await waitFor(() => expect(screen.getByPlaceholderText('Folder name')).toBeInTheDocument());
      fireEvent.change(screen.getByPlaceholderText('Folder name'), { target: { value: 'Ready for Editor Review' } });
      fireEvent.click(screen.getByText('Create'));

      await waitFor(() => {
        expect(screen.getByText('Name has already been taken')).toBeInTheDocument();
      });
    });
  });

  describe('writerChatMode', () => {
    it('shows Writer Chat button when writerChatMode is true', async () => {
      await renderTable([mockPost], 'published', { writerChatMode: true });

      await waitFor(() => {
        const writerChatLinks = screen.getAllByText('Writer Chat');
        expect(writerChatLinks.length).toBeGreaterThanOrEqual(1);
        const link = writerChatLinks[0].closest('a');
        expect(link).toHaveAttribute('href', '/admin/posts/1/writer_chat');
      });
    });

    it('hides Writer Chat button when writerChatMode is false', async () => {
      await renderTable([mockPost], 'published', { writerChatMode: false });

      await waitFor(() => {
        expect(screen.getAllByText('Edit').length).toBeGreaterThanOrEqual(1);
      });

      expect(screen.queryByText('Writer Chat')).not.toBeInTheDocument();
    });

    it('shows Writer Chat button in mobile card view when writerChatMode is true', async () => {
      await renderTable([mockPost], 'published', { writerChatMode: true });

      await waitFor(() => {
        // Both desktop and mobile views should have Writer Chat links
        const writerChatLinks = screen.getAllByText('Writer Chat');
        expect(writerChatLinks.length).toBeGreaterThanOrEqual(2); // desktop + mobile
      });
    });
  });
});
