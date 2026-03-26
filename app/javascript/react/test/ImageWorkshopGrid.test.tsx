import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ImageWorkshopGrid, ImageWorkshopData } from '../writer-chat/ImageWorkshopGrid';

const makeData = (overrides: Partial<ImageWorkshopData> = {}): ImageWorkshopData => ({
  ai_images: [
    { index: 1, media_id: 101, concept: 'Golden Gate at twilight', url: 'https://cdn.test.com/1.png', status: 'ready' },
    { index: 2, media_id: 102, concept: 'Bridge toll booth looming', url: 'https://cdn.test.com/2.png', status: 'ready' },
    { index: 3, media_id: 103, concept: 'Commuter in rain', url: 'https://cdn.test.com/3.png', status: 'ready' },
    { index: 4, media_id: 104, concept: 'Empty highway at dawn', url: 'https://cdn.test.com/4.png', status: 'ready' },
  ],
  bundle_photos: [],
  selected_index: null,
  ...overrides,
});

describe('ImageWorkshopGrid', () => {
  it('renders 2x2 grid with 4 images', () => {
    render(<ImageWorkshopGrid data={makeData()} />);
    const images = screen.getAllByRole('img');
    expect(images).toHaveLength(4);
    expect(images[0]).toHaveAttribute('src', 'https://cdn.test.com/1.png');
  });

  it('shows loading skeleton for generating images', () => {
    const data = makeData({
      ai_images: [
        { index: 1, media_id: null, concept: 'Generating...', url: null, status: 'generating' },
        { index: 2, media_id: 102, concept: 'Ready image', url: 'https://cdn.test.com/2.png', status: 'ready' },
      ],
    });
    render(<ImageWorkshopGrid data={data} />);
    // Only 1 real image (the ready one), the generating one shows a skeleton
    const images = screen.getAllByRole('img');
    expect(images).toHaveLength(1);
    // Skeleton has pulse animation
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('highlights selected image with ring', () => {
    const data = makeData({ selected_index: 2 });
    render(<ImageWorkshopGrid data={data} />);
    // The selected image container should have ring-bridge class
    const selectedContainer = document.querySelector('.ring-bridge');
    expect(selectedContainer).toBeTruthy();
    // Check the checkmark icon exists
    const checkmark = document.querySelector('.bg-bridge');
    expect(checkmark).toBeTruthy();
  });

  it('hides bundle section when empty', () => {
    render(<ImageWorkshopGrid data={makeData({ bundle_photos: [] })} />);
    expect(screen.queryByText('Source Photos')).not.toBeInTheDocument();
  });

  it('shows bundle photos when present', () => {
    const data = makeData({
      bundle_photos: [
        { media_id: 201, url: 'https://cdn.test.com/bundle1.png', source: 'AP Photo' },
      ],
    });
    render(<ImageWorkshopGrid data={data} />);
    expect(screen.getByText('Source Photos')).toBeInTheDocument();
    expect(screen.getByText('AP Photo')).toBeInTheDocument();
  });

  it('click calls onSelect with media_id and index', () => {
    const onSelect = vi.fn();
    render(<ImageWorkshopGrid data={makeData()} onSelect={onSelect} />);
    const images = screen.getAllByRole('img');
    fireEvent.click(images[1]); // Click second image
    expect(onSelect).toHaveBeenCalledWith(102, 2);
  });

  it('shows error state for failed images', () => {
    const data = makeData({
      ai_images: [
        { index: 1, media_id: null, concept: 'Bad concept', url: null, status: 'content_policy_error' },
      ],
    });
    render(<ImageWorkshopGrid data={data} />);
    expect(screen.getByText('Content policy')).toBeInTheDocument();
  });

  it('shows selection hint when no image selected', () => {
    render(<ImageWorkshopGrid data={makeData()} />);
    expect(screen.getByText(/Click an image to select/)).toBeInTheDocument();
  });

  it('hides selection hint when image is selected', () => {
    render(<ImageWorkshopGrid data={makeData({ selected_index: 1 })} />);
    expect(screen.queryByText(/Click an image to select/)).not.toBeInTheDocument();
  });

  it('does not call onSelect for failed images', () => {
    const onSelect = vi.fn();
    const data = makeData({
      ai_images: [
        { index: 1, media_id: null, concept: 'Bad concept', url: null, status: 'error' },
        { index: 2, media_id: 102, concept: 'Good image', url: 'https://cdn.test.com/2.png', status: 'ready' },
      ],
    });
    render(<ImageWorkshopGrid data={data} onSelect={onSelect} />);
    // The failed image renders as a non-clickable placeholder with "Failed" text
    const failedPlaceholder = screen.getByText('Failed');
    fireEvent.click(failedPlaceholder);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('only shows checkmark on currently selected image', () => {
    const data = makeData({ selected_index: 3 });
    render(<ImageWorkshopGrid data={data} />);
    // Should have exactly one checkmark (ring-bridge + bg-bridge)
    const checkmarks = document.querySelectorAll('.bg-bridge.rounded-full');
    expect(checkmarks).toHaveLength(1);
    // ring-bridge should only be on the selected card
    const rings = document.querySelectorAll('.ring-bridge');
    expect(rings).toHaveLength(1);
  });
});
