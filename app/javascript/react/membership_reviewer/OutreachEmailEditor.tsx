import React, { useState } from 'react';
import type { OutreachDraft } from './OutreachTypes';

interface OutreachEmailEditorProps {
  draft: OutreachDraft | null;
  membershipId: number;
  csrfToken: string;
  generateUrl: string;
  sendUrl: string;
  pingUrl: string;
  currentStep: string | null;
  pingAllowed: boolean;
  onGenerated: () => void;
  onSent: () => void;
}

const STEPS = [
  { value: 'step_1', label: 'Step 1: What issues?' },
  { value: 'step_2', label: 'Step 2: Tell me more' },
  { value: 'step_2b', label: 'Step 2b: Follow-up' },
  { value: 'ping', label: 'Ping: Check in' },
  { value: 'reply', label: 'Reply to applicant' },
];

export function OutreachEmailEditor({
  draft, membershipId, csrfToken, generateUrl, sendUrl, pingUrl,
  currentStep, pingAllowed, onGenerated, onSent
}: OutreachEmailEditorProps) {
  const [selectedStep, setSelectedStep] = useState<string>(suggestNextStep(currentStep));
  const [editSubject, setEditSubject] = useState(draft?.subject || '');
  const [editBody, setEditBody] = useState(draft?.body || '');
  const [loading, setLoading] = useState<string | null>(null);

  // Update editor when draft changes
  React.useEffect(() => {
    if (draft) {
      setEditSubject(draft.subject || draft.generated_subject || '');
      setEditBody(draft.body || draft.generated_body || '');
    }
  }, [draft?.id, draft?.status]);

  const handleGenerate = async (step?: string) => {
    const stepToGenerate = step || selectedStep;
    setLoading('generating');
    try {
      const url = generateUrl.replace(':id', String(membershipId));
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ step: stepToGenerate })
      });
      onGenerated();
    } catch (e) {
      console.error('[OutreachEmailEditor] Generate error:', e);
    } finally {
      setLoading(null);
    }
  };

  const handleSend = async () => {
    if (!draft || draft.status !== 'generated') return;
    setLoading('sending');
    try {
      const url = sendUrl.replace(':id', String(membershipId));
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({
          outreach_email_id: draft.id,
          final_subject: editSubject !== draft.generated_subject ? editSubject : undefined,
          final_body: editBody !== draft.generated_body ? editBody : undefined
        })
      });
      onSent();
    } catch (e) {
      console.error('[OutreachEmailEditor] Send error:', e);
    } finally {
      setLoading(null);
    }
  };

  const handlePing = async () => {
    setLoading('pinging');
    try {
      const url = pingUrl.replace(':id', String(membershipId));
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }
      });
      onGenerated();
    } catch (e) {
      console.error('[OutreachEmailEditor] Ping error:', e);
    } finally {
      setLoading(null);
    }
  };

  return (
    <div className="border-t border-gray-200 pt-3 space-y-3">
      {/* Step selector + generate */}
      <div className="flex items-center gap-2 flex-wrap">
        <select
          value={selectedStep}
          onChange={(e) => setSelectedStep(e.target.value)}
          className="text-sm border border-gray-300 rounded px-2 py-1 bg-white"
        >
          {STEPS.map(s => (
            <option key={s.value} value={s.value}>{s.label}</option>
          ))}
        </select>

        <button
          onClick={() => handleGenerate()}
          disabled={loading !== null}
          className="px-3 py-1 text-sm bg-slate-700 text-white rounded hover:bg-slate-800 disabled:opacity-50"
        >
          {loading === 'generating' ? 'Generating...' : 'Generate'}
        </button>

        {pingAllowed && (
          <button
            onClick={handlePing}
            disabled={loading !== null}
            className="px-3 py-1 text-sm bg-gray-200 text-gray-700 rounded hover:bg-gray-300 disabled:opacity-50"
          >
            {loading === 'pinging' ? 'Sending...' : 'Send Ping'}
          </button>
        )}
      </div>

      {/* Draft editor */}
      {draft && draft.status === 'generated' && (
        <div className="space-y-2">
          <input
            type="text"
            value={editSubject}
            onChange={(e) => setEditSubject(e.target.value)}
            className="w-full text-sm border border-gray-300 rounded px-2 py-1 bg-white"
            placeholder="Subject"
          />
          <textarea
            value={editBody}
            onChange={(e) => setEditBody(e.target.value)}
            rows={8}
            className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 bg-white font-mono leading-relaxed resize-y"
          />
          <div className="flex items-center gap-2">
            <button
              onClick={handleSend}
              disabled={loading !== null}
              className="px-4 py-1.5 text-sm bg-green-600 text-white rounded hover:bg-green-700 disabled:opacity-50 font-medium"
            >
              {loading === 'sending' ? 'Sending...' : 'Send'}
            </button>
            <button
              onClick={() => handleGenerate(draft.step || selectedStep)}
              disabled={loading !== null}
              className="px-3 py-1.5 text-sm bg-gray-200 text-gray-700 rounded hover:bg-gray-300 disabled:opacity-50"
            >
              Regenerate
            </button>
          </div>
        </div>
      )}

      {draft && draft.status === 'generating' && (
        <div className="text-sm text-gray-500 py-2">
          Generating email...
        </div>
      )}
    </div>
  );
}

function suggestNextStep(currentStep: string | null): string {
  switch (currentStep) {
    case null: case '': return 'step_1';
    case 'step_1': return 'step_2';
    case 'step_2': return 'step_2b';
    default: return 'step_1';
  }
}
