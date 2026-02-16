import React, { useState, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Highlighter } from './Highlighter';

interface HighlighterModalProps {
  mediaId: number;
  csrfToken: string;
  onClose: () => void;
}

function HighlighterModal({ mediaId, csrfToken, onClose }: HighlighterModalProps) {
  const [hasHighlights, setHasHighlights] = useState(false);
  const [saving, setSaving] = useState(false);
  const saveRef = useRef<(() => Promise<void>) | null>(null);

  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      handleCancel();
    }
  }, []);

  const handleCancel = useCallback(() => {
    // If there are unsaved highlights, confirm before closing
    if (hasHighlights) {
      if (!window.confirm('You have unsaved highlights. Close without saving?')) return;
    }
    onClose();
  }, [hasHighlights, onClose]);

  const handleSave = useCallback((result: { highlightSetId: number; contentMediaId: number; url: string }) => {
    // Composited and saved — reload page to show highlighted version
    window.location.reload();
  }, []);

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-2 md:p-6"
      onClick={handleBackdropClick}
    >
      <div
        className="bg-white rounded-lg shadow-xl flex flex-col"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '95vw', maxHeight: '95vh', width: '1400px', overflow: 'hidden' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-3 py-3 md:px-6 md:py-4" style={{ borderBottom: '1px solid #e5e7eb' }}>
          <h2 className="text-lg font-semibold" style={{ color: '#2F2C27' }}>Highlight Text</h2>
          <button
            onClick={handleCancel}
            className="text-xl leading-none px-2 py-1 rounded hover:bg-gray-100"
            style={{ color: '#6b7280' }}
            title="Close"
          >
            &times;
          </button>
        </div>

        {/* Body: Highlighter component */}
        <div className="flex-1 overflow-auto px-3 py-3 md:px-6 md:py-4">
          <Highlighter
            mode="modal"
            contentMediaId={mediaId}
            csrfToken={csrfToken}
            onSave={handleSave}
            onCancel={handleCancel}
            saveRef={saveRef}
          />
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-3 px-3 py-3 md:px-6 md:py-4" style={{ borderTop: '1px solid #e5e7eb' }}>
          <button
            onClick={handleCancel}
            className="px-4 py-2 min-h-[44px] text-sm rounded"
            style={{ border: '1px solid #d1d5db', color: '#374151' }}
          >
            Cancel
          </button>
          <button
            onClick={async () => {
              setSaving(true);
              try { await saveRef.current?.(); } finally { setSaving(false); }
            }}
            disabled={saving}
            className="px-4 py-2 min-h-[44px] text-sm rounded font-medium text-white"
            style={{
              background: saving ? '#9ca3af' : '#B04A32',
              cursor: saving ? 'not-allowed' : 'pointer',
            }}
          >
            {saving ? (
              <span className="flex items-center gap-2">
                <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                Saving…
              </span>
            ) : 'Save & Composite'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Function to open the modal - exposed on window for use from Stimulus
export function openHighlighterModal({ mediaId, csrfToken }: { mediaId: number; csrfToken: string }): void {
  const container = document.createElement('div');
  container.id = 'highlighter-modal';
  document.body.appendChild(container);

  const root = createRoot(container);

  const handleClose = () => {
    root.unmount();
    container.remove();
  };

  root.render(
    <HighlighterModal
      mediaId={mediaId}
      csrfToken={csrfToken}
      onClose={handleClose}
    />
  );
}

// Expose on window for Stimulus controller access
declare global {
  interface Window {
    openHighlighterModal: typeof openHighlighterModal;
  }
}
window.openHighlighterModal = openHighlighterModal;

export default HighlighterModal;
