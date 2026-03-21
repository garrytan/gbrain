import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { DraftPreview } from '../writer-chat/DraftPreview';

const basePost = {
  id: 1,
  title: 'Test Post Title',
  subtitle: 'A subtitle',
  body: 'Some body text',
  body_html: '<p>Some body text</p>',
  tldr: '',
  generated_at: '2026-03-01T00:00:00Z',
  generation_status: 'generated',
  generation_tier: 'quick' as const,
  channels: [],
};

describe('DraftPreview', () => {
  it('renders title', () => {
    render(<DraftPreview post={basePost} />);
    expect(screen.getByText('Test Post Title')).toBeInTheDocument();
  });

  it('renders subtitle as plain text', () => {
    render(<DraftPreview post={basePost} />);
    expect(screen.getByText('A subtitle')).toBeInTheDocument();
  });

  it('renders TLDR with markdown when tldr_html is provided', () => {
    const post = {
      ...basePost,
      tldr: '**Bold text** and *italic*',
      tldr_html: '<p><strong>Bold text</strong> and <em>italic</em></p>',
    };
    const { container } = render(<DraftPreview post={post} />);

    // Should render as HTML, not raw markdown
    const tldrDiv = container.querySelector('[class*="leading-relaxed"]');
    expect(tldrDiv).not.toBeNull();
    expect(tldrDiv!.innerHTML).toContain('<strong>Bold text</strong>');
    expect(tldrDiv!.innerHTML).toContain('<em>italic</em>');
    // Should NOT contain raw asterisks
    expect(tldrDiv!.textContent).not.toContain('**');
    expect(tldrDiv!.textContent).not.toContain('*italic*');
  });

  it('falls back to raw tldr text when tldr_html is missing', () => {
    const post = {
      ...basePost,
      tldr: 'Plain text TLDR',
      // no tldr_html
    };
    const { container } = render(<DraftPreview post={post} />);
    const tldrDiv = container.querySelector('[class*="leading-relaxed"]');
    expect(tldrDiv).not.toBeNull();
    // Even raw text gets sanitized through DOMPurify — it should still render
    expect(tldrDiv!.textContent).toContain('Plain text TLDR');
  });

  it('does not render TLDR section when tldr is empty', () => {
    const post = { ...basePost, tldr: '' };
    const { container } = render(<DraftPreview post={post} />);
    expect(container.querySelector('[class*="TL;DR"]')).toBeNull();
    expect(screen.queryByText('TL;DR')).not.toBeInTheDocument();
  });

  it('renders image caption with markdown when image_caption_html is provided', () => {
    const post = {
      ...basePost,
      image_caption: '**Bold caption** with a [link](https://example.com)',
      image_caption_html: '<strong>Bold caption</strong> with a <a href="https://example.com">link</a>',
    };
    const { container } = render(<DraftPreview post={post} />);

    const captionDiv = container.querySelector('.italic');
    expect(captionDiv).not.toBeNull();
    expect(captionDiv!.innerHTML).toContain('<strong>Bold caption</strong>');
    expect(captionDiv!.innerHTML).toContain('<a href="https://example.com">link</a>');
    expect(captionDiv!.textContent).not.toContain('**');
  });

  it('does not render caption section when image_caption is empty', () => {
    const post = { ...basePost, image_caption: '' };
    const { container } = render(<DraftPreview post={post} />);
    // No italic caption div should exist (only body prose div)
    const italicDivs = container.querySelectorAll('.italic');
    expect(italicDivs.length).toBe(0);
  });

  it('renders body_html through dangerouslySetInnerHTML', () => {
    const post = {
      ...basePost,
      body_html: '<h2>Heading</h2><p>Paragraph with <strong>bold</strong></p>',
    };
    const { container } = render(<DraftPreview post={post} />);
    const prose = container.querySelector('.prose');
    expect(prose).not.toBeNull();
    expect(prose!.innerHTML).toContain('<h2>Heading</h2>');
    expect(prose!.innerHTML).toContain('<strong>bold</strong>');
  });

  it('renders channels as tags', () => {
    const post = { ...basePost, channels: ['Housing', 'Policy'] };
    render(<DraftPreview post={post} />);
    expect(screen.getByText('Housing')).toBeInTheDocument();
    expect(screen.getByText('Policy')).toBeInTheDocument();
  });
});
