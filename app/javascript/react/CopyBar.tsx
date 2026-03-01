import React, { useState, useCallback } from 'react';

// ─── Copy Bar ─────────────────────────────────────────────────
//
// Hover-visible copy buttons on assistant messages.
// Copy Response, Copy Input (paired user message), Copy Reasoning.

// Inline SVG icons — no icon library dependency
function ClipboardIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

interface CopyBarProps {
  responseContent: string;
  inputContent?: string;
  reasoningContent?: string;
}

type CopyTarget = 'response' | 'input' | 'reasoning' | null;

export function CopyBar({ responseContent, inputContent, reasoningContent }: CopyBarProps) {
  const [copied, setCopied] = useState<CopyTarget>(null);

  const copyToClipboard = useCallback(async (text: string, target: CopyTarget) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(target);
      setTimeout(() => setCopied(null), 1200);
    } catch {
      // Clipboard API may be blocked in some contexts — fail silently
    }
  }, []);

  return (
    <div
      className="opacity-0 group-hover:opacity-100 transition-opacity duration-150 flex items-center gap-1 mt-1"
      data-testid="copy-bar"
    >
      <CopyButton
        label="Copy response"
        onClick={() => copyToClipboard(responseContent, 'response')}
        isCopied={copied === 'response'}
      />
      {inputContent && (
        <CopyButton
          label="Copy input"
          onClick={() => copyToClipboard(inputContent, 'input')}
          isCopied={copied === 'input'}
        />
      )}
      {reasoningContent && (
        <CopyButton
          label="Copy reasoning"
          onClick={() => copyToClipboard(reasoningContent, 'reasoning')}
          isCopied={copied === 'reasoning'}
        />
      )}
    </div>
  );
}

function CopyButton({
  label,
  onClick,
  isCopied,
}: {
  label: string;
  onClick: () => void;
  isCopied: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className="text-[10px] text-hills/50 hover:text-hills flex items-center gap-0.5 px-1 py-0.5 rounded hover:bg-fog/50 transition-colors"
      title={label}
      aria-label={label}
    >
      {isCopied ? <CheckIcon /> : <ClipboardIcon />}
      <span>{isCopied ? 'Copied' : label}</span>
    </button>
  );
}
