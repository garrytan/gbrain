import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { ItemList, FilterTabs, FilterDropdown, SidebarSearch } from './ItemList';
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

describe('FilterTabs', () => {
  const tabs = [
    { key: 'to_review', label: 'To Review' },
    { key: 'all', label: 'All' },
  ];

  it('renders all tabs', () => {
    render(<FilterTabs active="to_review" onChange={() => {}} tabs={tabs} />);
    expect(screen.getByText('To Review')).toBeTruthy();
    expect(screen.getByText('All')).toBeTruthy();
  });

  it('highlights the active tab', () => {
    render(<FilterTabs active="to_review" onChange={() => {}} tabs={tabs} />);
    const activeBtn = screen.getByText('To Review');
    expect(activeBtn.className).toContain('font-semibold');
    const inactiveBtn = screen.getByText('All');
    expect(inactiveBtn.className).toContain('font-normal');
  });

  it('calls onChange when tab is clicked', () => {
    const onChange = vi.fn();
    render(<FilterTabs active="to_review" onChange={onChange} tabs={tabs} />);
    fireEvent.click(screen.getByText('All'));
    expect(onChange).toHaveBeenCalledWith('all');
  });
});

describe('FilterDropdown', () => {
  const tabs = [
    { key: 'to_review', label: 'To Review' },
    { key: 'awaiting_reply', label: 'Awaiting Reply' },
    { key: 'all', label: 'All' },
  ];

  it('renders a select with all options', () => {
    render(<FilterDropdown active="to_review" onChange={() => {}} tabs={tabs} />);
    const select = screen.getByRole('combobox');
    expect(select).toBeTruthy();
    const options = select.querySelectorAll('option');
    expect(options).toHaveLength(3);
  });

  it('shows counts in option labels when provided', () => {
    render(<FilterDropdown active="to_review" onChange={() => {}} tabs={tabs} counts={{ to_review: 24, awaiting_reply: 5, all: 100 }} />);
    const options = screen.getByRole('combobox').querySelectorAll('option');
    expect(options[0].textContent).toBe('To Review (24)');
    expect(options[1].textContent).toBe('Awaiting Reply (5)');
    expect(options[2].textContent).toBe('All (100)');
  });

  it('calls onChange when selection changes', () => {
    const onChange = vi.fn();
    render(<FilterDropdown active="to_review" onChange={onChange} tabs={tabs} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'awaiting_reply' } });
    expect(onChange).toHaveBeenCalledWith('awaiting_reply');
  });
});

describe('SidebarSearch', () => {
  it('renders input with placeholder', () => {
    render(<SidebarSearch value="" onChange={() => {}} placeholder="Search..." />);
    expect(screen.getByPlaceholderText('Search...')).toBeTruthy();
  });

  it('calls onChange when typing', () => {
    const onChange = vi.fn();
    render(<SidebarSearch value="" onChange={onChange} placeholder="Search..." />);
    fireEvent.change(screen.getByPlaceholderText('Search...'), { target: { value: 'jane' } });
    expect(onChange).toHaveBeenCalledWith('jane');
  });

  it('shows clear button when value is non-empty', () => {
    render(<SidebarSearch value="test" onChange={() => {}} />);
    expect(screen.getByLabelText('Clear search')).toBeTruthy();
  });

  it('does not show clear button when value is empty', () => {
    render(<SidebarSearch value="" onChange={() => {}} />);
    expect(screen.queryByLabelText('Clear search')).toBeNull();
  });

  it('calls onChange with empty string when clear is clicked', () => {
    const onChange = vi.fn();
    render(<SidebarSearch value="test" onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('Clear search'));
    expect(onChange).toHaveBeenCalledWith('');
  });
});
