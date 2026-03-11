import React, { useEffect, useRef } from 'react';
import type { OutreachThreadMessage } from './OutreachTypes';

interface ConversationThreadProps {
  messages: OutreachThreadMessage[];
}

/** Dynamic step label: step_N → "Email N", legacy step_2b → "Email 3" */
function stepLabel(step: string | null | undefined): string {
  if (!step) return '';
  if (step === 'step_2b') return 'Email 3';
  const match = step.match(/^step_(\d+)$/);
  if (match) return `Email ${match[1]}`;
  // Special steps
  const specials: Record<string, string> = { accept: 'Accept', reject: 'Reject', reply: 'Reply' };
  return specials[step] || step;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function ConversationThread({ messages }: ConversationThreadProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  if (!messages.length) {
    return (
      <div className="flex items-center justify-center py-8 text-gray-400 text-sm">
        No conversation yet. Start outreach or accept/reject.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 py-3 overflow-y-auto max-h-[400px]">
      {messages.map((msg, i) => (
        <div
          key={`${msg.at}-${i}`}
          className={`flex ${msg.type === 'outbound' ? 'justify-end' : 'justify-start'}`}
        >
          <div
            className={`max-w-[80%] rounded-lg px-3 py-2 text-sm ${
              msg.type === 'outbound'
                ? 'bg-gray-100 text-gray-800'
                : 'bg-blue-50 text-gray-800 border border-blue-100'
            }`}
          >
            {/* Header */}
            <div className="flex items-center gap-2 mb-1 text-xs text-gray-500">
              {msg.type === 'outbound' && msg.step && (
                <span className="bg-gray-200 text-gray-600 px-1.5 py-0.5 rounded text-[10px] font-medium uppercase">
                  {stepLabel(msg.step)}
                </span>
              )}
              {msg.type === 'inbound' && msg.from && (
                <span className="font-medium text-gray-600">{msg.from}</span>
              )}
              <span>{formatDate(msg.at)}</span>
            </div>
            {/* Subject */}
            {msg.subject && msg.type === 'outbound' && (
              <div className="font-medium text-gray-700 mb-1">{msg.subject}</div>
            )}
            {/* Body */}
            <div className="whitespace-pre-wrap leading-relaxed">{msg.body}</div>
          </div>
        </div>
      ))}
      <div ref={bottomRef} />
    </div>
  );
}
