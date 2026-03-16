import React, { useState } from 'react';
import type { BookmarkFolder, AdminUser } from './types';

type Variant = 'light' | 'dark';

const styles: Record<Variant, {
  container: string;
  input: string;
  label: string;
  userLabel: string;
  error: string;
  createBtn: string;
  cancelBtn: string;
}> = {
  light: {
    container: 'p-2 space-y-2',
    input: 'w-full px-2 py-1 text-xs border border-fog-dark rounded focus:outline-none focus:border-amber-400',
    label: 'flex items-center gap-1.5 text-xs text-earth-dark cursor-pointer',
    userLabel: 'flex items-center gap-1.5 text-xs text-earth-dark cursor-pointer px-1 py-0.5 rounded hover:bg-fog',
    error: 'text-xs text-red-600',
    createBtn: 'px-2 py-1 text-xs font-medium bg-amber-500 text-white rounded hover:bg-amber-600 disabled:opacity-50 transition-colors',
    cancelBtn: 'px-2 py-1 text-xs text-hills hover:text-earth-dark transition-colors',
  },
  dark: {
    container: 'mt-1.5 p-1.5 bg-black/20 border border-white/10 rounded space-y-1.5',
    input: 'w-full bg-black/30 border border-white/10 rounded px-1.5 py-0.5 text-[10px] text-white placeholder-white/30 focus:outline-none focus:border-amber-500/50',
    label: 'flex items-center gap-1.5 text-[10px] text-white/70 cursor-pointer',
    userLabel: 'flex items-center gap-1.5 text-[10px] text-white/70 cursor-pointer px-0.5 py-0.5 rounded hover:bg-white/5',
    error: 'text-[10px] text-red-400',
    createBtn: 'px-1.5 py-0.5 text-[10px] font-medium bg-amber-600 text-white rounded hover:bg-amber-700 disabled:opacity-50 transition-colors',
    cancelBtn: 'text-[10px] text-white/50 hover:text-white/80 transition-colors',
  },
};

interface NewFolderFormProps {
  csrfToken: string;
  adminUsers: AdminUser[];
  variant?: Variant;
  onCreated: (folder: BookmarkFolder) => void;
  onCancel: () => void;
}

export function NewFolderForm({ csrfToken, adminUsers, variant = 'light', onCreated, onCancel }: NewFolderFormProps) {
  const [name, setName] = useState('');
  const [notifyEnabled, setNotifyEnabled] = useState(false);
  const [selectedNotifiers, setSelectedNotifiers] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const s = styles[variant];

  const toggleNotifier = (id: number) => {
    setSelectedNotifiers(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  };

  const handleCreate = async () => {
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch('/admin/bookmark_folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
        body: JSON.stringify({ name: name.trim(), notifier_ids: notifyEnabled ? selectedNotifiers : [] }),
      });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.errors?.join(', ') || 'Failed to create folder');
      }
      const folder = await response.json();
      onCreated({ id: folder.id, name: folder.name });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create folder');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={s.container}>
      <input
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Folder name"
        className={s.input}
        autoFocus
        onKeyDown={(e) => { if (e.key === 'Enter') handleCreate(); if (e.key === 'Escape') onCancel(); }}
      />
      <label className={s.label}>
        <input type="checkbox" checked={notifyEnabled} onChange={(e) => setNotifyEnabled(e.target.checked)} className={`rounded ${variant === 'dark' ? 'border-white/20' : 'border-fog-dark'}`} />
        Notify people
      </label>
      {notifyEnabled && (
        <div className={`space-y-0.5 ${variant === 'dark' ? 'max-h-24' : 'max-h-32'} overflow-y-auto`}>
          {adminUsers.map(u => (
            <label key={u.id} className={s.userLabel}>
              <input type="checkbox" checked={selectedNotifiers.includes(u.id)} onChange={() => toggleNotifier(u.id)} className={`rounded ${variant === 'dark' ? 'border-white/20' : 'border-fog-dark'}`} />
              {u.name}
            </label>
          ))}
        </div>
      )}
      {error && <div className={s.error}>{error}</div>}
      <div className="flex items-center gap-1.5">
        <button onClick={handleCreate} disabled={saving || !name.trim()} className={s.createBtn}>
          {saving ? 'Creating...' : 'Create'}
        </button>
        <button onClick={onCancel} className={s.cancelBtn}>
          Cancel
        </button>
      </div>
    </div>
  );
}
