import React from 'react';
import { statusIcon, statusColor } from './helpers';

export interface ListItem {
  id: number;
  label: string;
  subLabel: string;
  status: string;
}

export function ItemList({ items, selectedId, onSelect, emptyMessage }: {
  items: ListItem[];
  selectedId: number | null;
  onSelect: (id: number) => void;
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
            <span className="font-medium truncate">
              {item.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
