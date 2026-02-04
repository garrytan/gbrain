import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import VideoThumbnailSelector, { openVideoThumbnailSelector } from '../VideoThumbnailSelector';

describe('VideoThumbnailSelector', () => {
  const defaultProps = {
    videoUrl: 'https://cdn.example.com/video.mp4',
    mediaId: 123,
    onClose: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock CSRF token
    document.head.innerHTML = '<meta name="csrf-token" content="test-token">';
    // Reset fetch mock
    vi.mocked(fetch).mockReset();
  });

  afterEach(() => {
    // Clean up any modal containers
    const modal = document.getElementById('video-thumbnail-modal');
    if (modal) modal.remove();
  });

  it('renders modal with video and controls', () => {
    render(<VideoThumbnailSelector {...defaultProps} />);

    expect(screen.getByText('Set Video Thumbnail')).toBeInTheDocument();
    expect(screen.getByRole('slider')).toBeInTheDocument();
    expect(screen.getByText('Cancel')).toBeInTheDocument();
    expect(screen.getByText('Save as Thumbnail')).toBeInTheDocument();
  });

  it('renders instruction text', () => {
    render(<VideoThumbnailSelector {...defaultProps} />);

    expect(screen.getByText(/Scrub to the frame/)).toBeInTheDocument();
  });

  it('calls onClose when Cancel clicked', () => {
    render(<VideoThumbnailSelector {...defaultProps} />);

    fireEvent.click(screen.getByText('Cancel'));

    expect(defaultProps.onClose).toHaveBeenCalled();
  });

  it('calls onClose when clicking backdrop', () => {
    render(<VideoThumbnailSelector {...defaultProps} />);

    // Click the backdrop (the outer div with bg-black/50)
    const backdrop = screen.getByText('Set Video Thumbnail').closest('.fixed');
    fireEvent.click(backdrop!);

    expect(defaultProps.onClose).toHaveBeenCalled();
  });

  it('does not close when clicking modal content', () => {
    render(<VideoThumbnailSelector {...defaultProps} />);

    // Click on the title text inside the modal
    fireEvent.click(screen.getByText('Set Video Thumbnail'));

    expect(defaultProps.onClose).not.toHaveBeenCalled();
  });

  it('submits timestamp to API on save', async () => {
    const reloadMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { reload: reloadMock },
      writable: true,
    });

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, thumbnail_url: 'https://cdn.example.com/frame.jpg' }),
    } as Response);

    render(<VideoThumbnailSelector {...defaultProps} />);

    fireEvent.click(screen.getByText('Save as Thumbnail'));

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/admin/content_media/123/set_thumbnail',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'X-CSRF-Token': 'test-token',
            'Accept': 'application/json',
          }),
        })
      );
    });

    // Check the body was sent correctly
    const callArgs = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(callArgs[1]?.body as string);
    expect(body).toHaveProperty('timestamp');

    await waitFor(() => {
      expect(reloadMock).toHaveBeenCalled();
    });
  });

  it('shows error on API failure', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      json: async () => ({ success: false, error: 'FFmpeg failed' }),
    } as Response);

    render(<VideoThumbnailSelector {...defaultProps} />);

    fireEvent.click(screen.getByText('Save as Thumbnail'));

    await waitFor(() => {
      expect(screen.getByText('FFmpeg failed')).toBeInTheDocument();
    });
  });

  it('shows generic error message on network failure', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('Network error'));

    render(<VideoThumbnailSelector {...defaultProps} />);

    fireEvent.click(screen.getByText('Save as Thumbnail'));

    await waitFor(() => {
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });
  });

  it('disables buttons while saving', async () => {
    // Create a promise that won't resolve during the test
    vi.mocked(fetch).mockImplementation(
      () => new Promise(() => {})
    );

    render(<VideoThumbnailSelector {...defaultProps} />);

    fireEvent.click(screen.getByText('Save as Thumbnail'));

    await waitFor(() => {
      expect(screen.getByText('Extracting frame...')).toBeInTheDocument();
      expect(screen.getByText('Cancel')).toBeDisabled();
    });
  });

  it('updates time display when scrubbing', async () => {
    render(<VideoThumbnailSelector {...defaultProps} />);

    // Simulate video loading with duration
    const video = document.querySelector('video');
    expect(video).toBeTruthy();

    // Mock the duration property
    Object.defineProperty(video, 'duration', { value: 120, writable: true });

    // Fire loadedMetadata event
    fireEvent.loadedMetadata(video!);

    // Check initial display shows 0:00 / 2:00
    expect(screen.getByText(/0:00/)).toBeInTheDocument();
    expect(screen.getByText(/2:00/)).toBeInTheDocument();

    // Scrub to 1:30 (90 seconds)
    const slider = screen.getByRole('slider');
    fireEvent.change(slider, { target: { value: '90' } });

    expect(screen.getByText(/1:30/)).toBeInTheDocument();
  });

  it('formats time correctly for various values', () => {
    render(<VideoThumbnailSelector {...defaultProps} />);

    const video = document.querySelector('video');
    Object.defineProperty(video, 'duration', { value: 3665, writable: true }); // ~61 minutes
    fireEvent.loadedMetadata(video!);

    const slider = screen.getByRole('slider');

    // Test 0 seconds
    fireEvent.change(slider, { target: { value: '0' } });
    expect(screen.getByText(/0:00/)).toBeInTheDocument();

    // Test 65 seconds (1:05)
    fireEvent.change(slider, { target: { value: '65' } });
    expect(screen.getByText(/1:05/)).toBeInTheDocument();

    // Test 600 seconds (10:00)
    fireEvent.change(slider, { target: { value: '600' } });
    expect(screen.getByText(/10:00/)).toBeInTheDocument();
  });
});

describe('openVideoThumbnailSelector', () => {
  beforeEach(() => {
    // Mock CSRF token
    document.head.innerHTML = '<meta name="csrf-token" content="test-token">';
    vi.mocked(fetch).mockReset();
  });

  afterEach(() => {
    // Clean up modal
    const modal = document.getElementById('video-thumbnail-modal');
    if (modal) modal.remove();
  });

  it('creates modal container and renders component', async () => {
    openVideoThumbnailSelector('https://cdn.example.com/video.mp4', 456);

    expect(document.getElementById('video-thumbnail-modal')).toBeTruthy();

    // Wait for async render
    await waitFor(() => {
      expect(screen.getByText('Set Video Thumbnail')).toBeInTheDocument();
    });
  });

  it('removes modal container when closed', async () => {
    openVideoThumbnailSelector('https://cdn.example.com/video.mp4', 456);

    expect(document.getElementById('video-thumbnail-modal')).toBeTruthy();

    // Wait for component to render, then click Cancel to close
    await waitFor(() => {
      expect(screen.getByText('Cancel')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Cancel'));

    await waitFor(() => {
      expect(document.getElementById('video-thumbnail-modal')).toBeFalsy();
    });
  });
});
