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
  const saveRef = useRef<(() => void) | null>(null);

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
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={handleBackdropClick}
      style={{ padding: '24px' }}
    >
      <div
        className="bg-white rounded-lg shadow-xl flex flex-col"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '95vw', maxHeight: '95vh', width: '1400px', overflow: 'hidden' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4" style={{ borderBottom: '1px solid #e5e7eb' }}>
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
        <div className="flex-1 overflow-auto px-6 py-4">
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
        <div className="flex justify-end gap-3 px-6 py-4" style={{ borderTop: '1px solid #e5e7eb' }}>
          <button
            onClick={handleCancel}
            className="px-4 py-2 text-sm rounded"
            style={{ border: '1px solid #d1d5db', color: '#374151' }}
          >
            Cancel
          </button>
          <button
            onClick={() => saveRef.current?.()}
            className="px-4 py-2 text-sm rounded font-medium text-white"
            style={{ background: '#B04A32' }}
          >
            Save & Composite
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
