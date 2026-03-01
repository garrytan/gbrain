import React, { useState, useCallback } from 'react';

// ─── Model Selector (Admin Only) ──────────────────────────────
//
// Dropdown selectors for model and thinking mode.
// Only rendered for admin users. Sends model/thinking_mode
// as params with each message POST.

export interface ModelSelection {
  model: string;
  thinkingMode: string;
}

const MODELS = [
  { value: 'haiku', label: 'Haiku' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'opus', label: 'Opus' },
] as const;

const THINKING_MODES = [
  { value: 'none', label: 'No thinking' },
  { value: 'adaptive', label: 'Adaptive' },
  { value: 'extended', label: 'Extended' },
] as const;

export function ModelSelector({
  isAdmin,
  onChange,
}: {
  isAdmin: boolean;
  onChange: (selection: ModelSelection) => void;
}) {
  const [model, setModel] = useState('sonnet');
  const [thinkingMode, setThinkingMode] = useState('adaptive');

  const handleModelChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const newModel = e.target.value;
    setModel(newModel);
    onChange({ model: newModel, thinkingMode });
  }, [thinkingMode, onChange]);

  const handleThinkingChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const newThinking = e.target.value;
    setThinkingMode(newThinking);
    onChange({ model, thinkingMode: newThinking });
  }, [model, onChange]);

  if (!isAdmin) return null;

  return (
    <div className="flex items-center gap-2 text-xs text-hills" data-testid="model-selector">
      <select
        value={model}
        onChange={handleModelChange}
        className="bg-transparent border border-fog-dark rounded px-1.5 py-0.5 text-xs focus:outline-none focus:ring-1 focus:ring-bridge"
        aria-label="Model"
      >
        {MODELS.map((m) => (
          <option key={m.value} value={m.value}>{m.label}</option>
        ))}
      </select>
      <select
        value={thinkingMode}
        onChange={handleThinkingChange}
        className="bg-transparent border border-fog-dark rounded px-1.5 py-0.5 text-xs focus:outline-none focus:ring-1 focus:ring-bridge"
        aria-label="Thinking mode"
      >
        {THINKING_MODES.map((t) => (
          <option key={t.value} value={t.value}>{t.label}</option>
        ))}
      </select>
    </div>
  );
}

export function getDefaultSelection(): ModelSelection {
  return { model: 'sonnet', thinkingMode: 'adaptive' };
}
