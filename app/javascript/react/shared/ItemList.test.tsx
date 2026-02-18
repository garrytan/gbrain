import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { ItemList } from './ItemList';
import type { ListItem } from './ItemList';

const items: ListItem[] = [
  { id: 1, label: 'Alice', subLabel: 'alice@example.com', status: 'generated' },
  { id: 2, label: 'Bob', subLabel: 'bob@example.com', status: 'approved' },
  { id: 3, label: 'Carol', subLabel: 'carol@example.com', status: 'skipped' },
];

describe('ItemList', () => {
  it('renders all items', () => {
    render(<ItemList items={items} selectedId={null} onSelect={() => {}} />);
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.getByText('Carol')).toBeTruthy();
  });

  it('renders email sub-labels as tooltips', () => {
    render(<ItemList items={items} selectedId={null} onSelect={() => {}} />);
    expect(screen.getByTitle('alice@example.com')).toBeTruthy();
    expect(screen.getByTitle('bob@example.com')).toBeTruthy();
  });

  it('shows status icons for each item', () => {
    render(<ItemList items={items} selectedId={null} onSelect={() => {}} />);
    // generated = open circle, approved = filled circle, skipped = circle with line
    expect(screen.getByText('\u25CB')).toBeTruthy();  // generated
    expect(screen.getByText('\u25CF')).toBeTruthy();  // approved
    expect(screen.getByText('\u2298')).toBeTruthy();  // skipped
  });

  it('highlights selected item with bridge color', () => {
    render(<ItemList items={items} selectedId={2} onSelect={() => {}} />);
    const bobItem = screen.getByText('Bob').closest('[class*="cursor-pointer"]');
    expect(bobItem?.style.background).toContain('var(--bridge');
    expect(bobItem?.style.color).toBe('white');
  });

  it('calls onSelect when item is clicked', () => {
    const onSelect = vi.fn();
    render(<ItemList items={items} selectedId={null} onSelect={onSelect} />);
    fireEvent.click(screen.getByText('Carol'));
    expect(onSelect).toHaveBeenCalledWith(3);
  });

  it('shows empty message when items list is empty', () => {
    render(<ItemList items={[]} selectedId={null} onSelect={() => {}} emptyMessage="Nothing here" />);
    expect(screen.getByText('Nothing here')).toBeTruthy();
  });

  it('does not show empty message when items exist', () => {
    render(<ItemList items={items} selectedId={null} onSelect={() => {}} emptyMessage="Nothing here" />);
    expect(screen.queryByText('Nothing here')).toBeNull();
  });

  it('does not render empty message div when emptyMessage is not provided', () => {
    const { container } = render(<ItemList items={[]} selectedId={null} onSelect={() => {}} />);
    expect(container.querySelector('.p-6')).toBeNull();
  });
});
