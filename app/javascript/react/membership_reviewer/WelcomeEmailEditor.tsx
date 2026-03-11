import React, { useState, useEffect, useRef } from 'react';
import type { WelcomeEmail } from './ReviewerTypes';

interface WelcomeEmailEditorProps {
  welcomeEmail: WelcomeEmail | null;
  onRegenerate: () => void;
  loadingAction: string | null;
  editSubject: string;
  editBody: string;
  onEditSubject: (val: string) => void;
  onEditBody: (val: string) => void;
  onResetEdits: () => void;
  autosaveStatus: 'idle' | 'saving' | 'saved';
}

export function WelcomeEmailEditor({
  welcomeEmail, onRegenerate, loadingAction, editSubject, editBody,
  onEditSubject, onEditBody, onResetEdits, autosaveStatus
}: WelcomeEmailEditorProps) {
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [generatingElapsed, setGeneratingElapsed] = useState(0);

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.style.height = 'auto';
      bodyRef.current.style.height = bodyRef.current.scrollHeight + 'px';
    }
  }, [editBody]);

  useEffect(() => {
    if (!welcomeEmail || (welcomeEmail.status !== 'generating' && welcomeEmail.status !== 'pending')) {
      setGeneratingElapsed(0);
      return;
    }
    setGeneratingElapsed(0);
    const timer = window.setInterval(() => setGeneratingElapsed(prev => prev + 1), 1000);
    return () => clearInterval(timer);
  }, [welcomeEmail?.id, welcomeEmail?.status]);

  if (!welcomeEmail) {
    return (
      <div className="p-6 text-center text-gray-400">
        <div className="text-sm mb-2">No welcome email generated</div>
        <button
          onClick={onRegenerate}
          disabled={!!loadingAction}
          className="px-3 py-1.5 text-sm border border-gray-300 rounded cursor-pointer bg-white"
        >
          Generate Welcome Email
        </button>
      </div>
    );
  }

  if (welcomeEmail.status === 'generating' || welcomeEmail.status === 'pending') {
    return (
      <div className="p-6 text-center">
        <div className="text-sm text-amber-600 mb-2">Generating welcome email...</div>
        <div className="w-10 h-10 border-[3px] border-gray-200 border-t-amber-600 rounded-full animate-spin mx-auto" />
        {generatingElapsed > 30 && (
          <div className="mt-4">
            <div className="text-xs text-gray-400 mb-2">Taking longer than expected</div>
            <button
              onClick={onRegenerate}
              disabled={!!loadingAction}
              className="px-2.5 py-1 text-xs border border-gray-300 rounded cursor-pointer bg-white text-gray-500"
            >
              {loadingAction === 'regenerate' ? 'Regenerating...' : 'Try Again'}
            </button>
          </div>
        )}
      </div>
    );
  }

  const isEdited = editSubject !== (welcomeEmail.generated_subject || '') || editBody !== (welcomeEmail.generated_body || '');

  return (
    <div className="p-3 overflow-y-auto flex-1 flex flex-col gap-2">
      <div className="flex justify-between items-center">
        <div className="flex items-center gap-1.5">
          {isEdited && (
            <span className="text-xs bg-blue-100 text-blue-700 px-1.5 py-px rounded font-semibold">Edited</span>
          )}
          {autosaveStatus === 'saving' && <span className="text-[11px] text-gray-400">Saving...</span>}
          {autosaveStatus === 'saved' && <span className="text-[11px] text-emerald-500">Saved</span>}
        </div>
        <div className="flex gap-1">
          {isEdited && (
            <button
              onClick={onResetEdits}
              className="px-2 py-0.5 text-xs border border-gray-300 rounded cursor-pointer bg-white text-gray-500"
            >
              Reset
            </button>
          )}
        </div>
      </div>

      <div>
        <label className="text-xs text-gray-500 block mb-0.5">Subject</label>
        <input
          type="text"
          value={editSubject}
          onChange={e => onEditSubject(e.target.value)}
          className="w-full px-2 py-1.5 border border-gray-300 rounded text-sm bg-white"
        />
      </div>

      <div className="flex-1 flex flex-col">
        <label className="text-xs text-gray-500 block mb-0.5">Body</label>
        <textarea
          ref={bodyRef}
          value={editBody}
          onChange={e => onEditBody(e.target.value)}
          className="w-full p-2 border border-gray-300 rounded text-sm font-sans leading-normal resize-none min-h-[300px] bg-white flex-1"
        />
      </div>
    </div>
  );
}
