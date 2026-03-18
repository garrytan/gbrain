import React from 'react';
import { ToolCard } from './types';

export function Spinner({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

export function TabButton({ active, onClick, children, badge }: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  badge?: number | string;
}) {
  return (
    <button
      onClick={onClick}
      className={`
        relative px-3 py-2.5 text-xs font-medium tracking-wide uppercase transition-all duration-150
        border-b-2 whitespace-nowrap
        ${active
          ? 'text-earth-dark border-earth-dark'
          : 'text-hills border-transparent hover:text-earth hover:border-fog-dark'
        }
      `}
    >
      {children}
      {badge !== undefined && (
        <span className={`
          ml-1.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1
          text-[10px] font-bold rounded-full
          ${active ? 'bg-earth-dark text-white' : 'bg-fog-dark text-hills'}
        `}>
          {badge}
        </span>
      )}
    </button>
  );
}

export function ToolCardView({ tool }: { tool: ToolCard }) {
  const isRunning = tool.status === 'running';
  return (
    <div className={`
      flex items-center gap-2 px-3 py-2 rounded text-xs
      ${isRunning ? 'bg-blue-50 text-blue-700' : 'bg-fog/50 text-hills'}
    `}>
      {isRunning ? (
        <Spinner className="h-3 w-3 text-blue-500" />
      ) : (
        <svg className="h-3 w-3 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
        </svg>
      )}
      <span className="font-medium">{tool.displayName}</span>
      {tool.query && <span className="text-hills/60 truncate max-w-[200px]">"{tool.query}"</span>}
      {tool.durationMs !== undefined && (
        <span className="text-hills/50 ml-auto">{(tool.durationMs / 1000).toFixed(1)}s</span>
      )}
    </div>
  );
}
