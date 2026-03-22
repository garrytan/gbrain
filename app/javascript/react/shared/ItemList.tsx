import React from 'react';
import { statusIcon, statusColor } from './helpers';

export interface ListItem {
  id: number | string;
  type?: 'conversation' | 'article_idea';
  label: string;
  subLabel: string;
  status: string;
  badge?: string;
  badgeColor?: string;
  timeText?: string;
  trailingText?: string;
  trailingColor?: string;
}

export function FilterTabs({ active, onChange, tabs }: {
  active: string;
  onChange: (v: string) => void;
  tabs: { key: string; label: string }[];
}) {
  return (
    <div className="flex items-center gap-3 mb-1">
      {tabs.map(tab => (
        <button
          key={tab.key}
          onClick={() => onChange(tab.key)}
          className={`text-sm border-0 bg-transparent cursor-pointer px-0 pb-0.5 ${
            active === tab.key
              ? 'font-semibold text-gray-800 border-b-2 border-gray-800'
              : 'font-normal text-gray-400 hover:text-gray-600'
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

export function FilterDropdown({ active, onChange, tabs, counts }: {
  active: string;
  onChange: (v: string) => void;
  tabs: { key: string; label: string }[];
  counts?: Record<string, number>;
}) {
  return (
    <select
      value={active}
      onChange={e => onChange(e.target.value)}
      className="text-sm border border-gray-300 rounded bg-white px-2 py-1 cursor-pointer outline-none focus:border-blue-400 w-full"
    >
      {tabs.map(tab => {
        const count = counts?.[tab.key];
        const label = count != null ? `${tab.label} (${count})` : tab.label;
        return <option key={tab.key} value={tab.key}>{label}</option>;
      })}
    </select>
  );
}

export function SidebarSearch({ value, onChange, placeholder }: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div className="relative">
      <input
        type="text"
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder || 'Search...'}
        className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white outline-none focus:border-blue-400"
      />
      {value && (
        <button
          onClick={() => onChange('')}
          className="absolute right-1 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 border-0 bg-transparent cursor-pointer text-xs leading-none p-0"
          aria-label="Clear search"
        >
          ✕
        </button>
      )}
    </div>
  );
}

export function ItemList({ items, selectedId, onSelect, emptyMessage }: {
  items: ListItem[];
  selectedId: number | string | null;
  onSelect: (id: number | string) => void;
  emptyMessage?: string;
}) {
  return (
    <div className="overflow-y-auto flex-1">
      {items.length === 0 && emptyMessage && (
        <div className="p-6 text-center text-gray-400 text-[13px]">
          {emptyMessage}
        </div>
      )}
      {items.map(item => {
        const isSelected = selectedId === item.id;
        return (
          <div
            key={item.id}
            onClick={() => onSelect(item.id)}
            title={item.subLabel}
            className="py-1 px-2 cursor-pointer border-b border-[var(--fog-light,#e5e7eb)] text-[12px] flex items-center gap-1.5"
            style={{
              background: isSelected ? 'var(--bridge, #B04A32)' : 'transparent',
              color: isSelected ? 'white' : undefined,
            }}
          >
            <span className="text-xs shrink-0" style={{ color: isSelected ? 'rgba(255,255,255,0.8)' : statusColor(item.status) }}>
              {statusIcon(item.status)}
            </span>
            {item.type === 'article_idea' && (
              <span className={`shrink-0 px-1 py-0.5 text-[9px] font-bold rounded ${isSelected ? 'bg-white/20' : 'bg-amber-100 text-amber-700'}`}>
                IDEA
              </span>
            )}
            {item.badge && (
              <span
                className={`shrink-0 px-1 py-0.5 text-[9px] font-bold rounded ${isSelected ? 'bg-white/20 text-white' : ''}`}
                style={!isSelected && item.badgeColor ? { background: item.badgeColor + '20', color: item.badgeColor } : undefined}
              >
                {item.badge}
              </span>
            )}
            <span className="font-medium truncate">
              {item.label}
            </span>
            {item.timeText && (
              <span
                className="shrink-0 ml-auto mr-1 text-[10px]"
                style={{ color: isSelected ? 'rgba(255,255,255,0.5)' : '#9ca3af' }}
              >
                {item.timeText}
              </span>
            )}
            {item.trailingText && (
              <span
                className="shrink-0 text-[10px] font-medium"
                style={{ color: isSelected ? 'rgba(255,255,255,0.7)' : (item.trailingColor || '#9ca3af') }}
              >
                {item.trailingText}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function LoadMoreButton({ hasMore, loading, onClick }: {
  hasMore: boolean;
  loading: boolean;
  onClick: () => void;
}) {
  if (!hasMore) return null;
  return (
    <div className="p-2 text-center shrink-0 border-t border-[var(--fog-light,#e5e7eb)]">
      <button
        onClick={onClick}
        disabled={loading}
        className="text-xs text-blue-600 bg-transparent border-0 cursor-pointer hover:underline disabled:text-gray-400 disabled:cursor-default"
      >
        {loading ? 'Loading...' : 'Load more'}
      </button>
    </div>
  );
}
