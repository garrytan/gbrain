import React, { useCallback } from 'react';
import { createPortal } from 'react-dom';

export function Spinner({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
    </svg>
  );
}

interface ActionButtonProps {
  onClick: () => void;
  loading?: boolean;
  loadingText?: string;
  className?: string;
  children: React.ReactNode;
  confirm?: string;
  disabled?: boolean;
  title?: string;
}

export function ActionButton({ onClick, loading, loadingText, className, children, confirm, disabled, title }: ActionButtonProps) {
  const handleClick = useCallback(() => {
    if (disabled) return;
    if (confirm && !window.confirm(confirm)) return;
    onClick();
  }, [onClick, confirm, disabled]);

  const disabledStyle = loading ? 'opacity-75 cursor-wait' : disabled ? 'opacity-50 cursor-not-allowed' : '';

  return (
    <button
      onClick={handleClick}
      disabled={loading || disabled}
      className={`${className || ''} ${disabledStyle}`}
      title={title}
      style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}
    >
      {loading ? (
        <span className="flex items-center gap-2">
          <Spinner />
          {loadingText}
        </span>
      ) : (
        children
      )}
    </button>
  );
}

export function PortalOverlay({ children }: { children: React.ReactNode }) {
  return createPortal(children, document.body);
}
