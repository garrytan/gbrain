import React, { useState } from 'react';
import type { OutreachDraft } from './OutreachTypes';

interface OutreachEmailEditorProps {
  draft: OutreachDraft | null;
  membershipId: number;
  csrfToken: string;
  generateUrl: string;
  sendUrl: string;
  pingUrl: string;
  decideUrl: string;
  currentStep: string | null;
  pingAllowed: boolean;
  applicantName: string;
  onGenerated: () => void;
  onSent: () => void;
  onDecided: (status: string) => void;
}

const PIPELINE_STEPS = [
  { key: 'step_1', label: 'Step 1', shortLabel: 'S1', description: 'What issues?' },
  { key: 'step_2', label: 'Step 2', shortLabel: 'S2', description: 'Tell me more' },
  { key: 'step_2b', label: 'Step 2b', shortLabel: '2b', description: 'Follow-up' },
] as const;

const STEP_OPTIONS = [
  { value: 'step_1', label: 'Step 1: What issues?' },
  { value: 'step_2', label: 'Step 2: Tell me more' },
  { value: 'step_2b', label: 'Step 2b: Follow-up' },
  { value: 'ping', label: 'Ping: Check in' },
  { value: 'reply', label: 'Reply to applicant' },
];

export function OutreachEmailEditor({
  draft, membershipId, csrfToken, generateUrl, sendUrl, pingUrl, decideUrl,
  currentStep, pingAllowed, applicantName, onGenerated, onSent, onDecided
}: OutreachEmailEditorProps) {
  const [selectedStep, setSelectedStep] = useState<string>(suggestNextStep(currentStep));
  const [editSubject, setEditSubject] = useState(draft?.subject || '');
  const [editBody, setEditBody] = useState(draft?.body || '');
  const [loading, setLoading] = useState<string | null>(null);
  const [showDecision, setShowDecision] = useState(false);
  const [decisionType, setDecisionType] = useState<'accept' | 'reject' | null>(null);
  const [withEmail, setWithEmail] = useState(true);
  const [showStepOverride, setShowStepOverride] = useState(false);

  React.useEffect(() => {
    if (draft) {
      setEditSubject(draft.subject || draft.generated_subject || '');
      setEditBody(draft.body || draft.generated_body || '');
    }
  }, [draft?.id, draft?.status]);

  // Reset step selector when currentStep changes (e.g. after send)
  React.useEffect(() => {
    setSelectedStep(suggestNextStep(currentStep));
    setShowStepOverride(false);
  }, [currentStep]);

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

  const handleDecision = async () => {
    if (!decisionType) return;
    setLoading('deciding');
    try {
      const url = decideUrl.replace(':id', String(membershipId));
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ decision: decisionType, with_email: withEmail })
      });
      const data = await res.json();
      onDecided(data.status);
      setShowDecision(false);
      setDecisionType(null);
    } catch (e) {
      console.error('[OutreachEmailEditor] Decision error:', e);
    } finally {
      setLoading(null);
    }
  };

  const pipelineIndex = currentStep ? PIPELINE_STEPS.findIndex(s => s.key === currentStep) : -1;
  const nextStep = suggestNextStep(currentStep);
  const nextStepLabel = STEP_OPTIONS.find(s => s.value === nextStep)?.label || nextStep;
  const hasDraft = draft && draft.status === 'generated';
  const isGenerating = draft?.status === 'generating' || loading === 'generating';

  return (
    <div className="space-y-0">
      {/* ── Pipeline Stepper ── */}
      <div className="flex items-center gap-1 px-3 pt-3 pb-2">
        {/* "New" node */}
        <PipelineNode
          label="New"
          active={currentStep === null}
          completed={currentStep !== null}
        />
        <PipelineConnector completed={currentStep !== null} />

        {PIPELINE_STEPS.map((step, i) => {
          const isCompleted = pipelineIndex > i;
          const isActive = currentStep === step.key;
          return (
            <React.Fragment key={step.key}>
              <PipelineNode
                label={step.label}
                description={step.description}
                active={isActive}
                completed={isCompleted}
              />
              {i < PIPELINE_STEPS.length - 1 && (
                <PipelineConnector completed={isCompleted} />
              )}
            </React.Fragment>
          );
        })}

        <PipelineConnector completed={false} />
        <PipelineNode label="Decision" active={false} completed={false} />
      </div>

      {/* ── Primary Action Area ── */}
      <div className="px-3 pb-3">
        {/* State: Generating */}
        {isGenerating && (
          <div className="flex items-center gap-2 py-4 px-3 bg-amber-50 border border-amber-200 rounded-md">
            <span className="inline-block animate-spin text-amber-600">&#9696;</span>
            <span className="text-sm text-amber-800">Generating email for {applicantName}...</span>
          </div>
        )}

        {/* State: Draft ready to review & send */}
        {hasDraft && !isGenerating && (
          <div className="border border-gray-200 rounded-md overflow-hidden">
            <div className="flex items-center justify-between px-3 py-1.5 bg-gray-50 border-b border-gray-200">
              <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">
                Draft — {STEP_OPTIONS.find(s => s.value === draft.step)?.label || draft.step}
              </span>
              <span className="text-xs text-green-600 font-medium">Ready to send</span>
            </div>
            <div className="p-3 space-y-2">
              <input
                type="text"
                value={editSubject}
                onChange={(e) => setEditSubject(e.target.value)}
                className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 bg-white font-medium"
                placeholder="Subject"
              />
              <textarea
                value={editBody}
                onChange={(e) => setEditBody(e.target.value)}
                rows={8}
                className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 bg-white font-mono leading-relaxed resize-y"
              />
            </div>
            <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 border-t border-gray-200">
              <button
                onClick={handleSend}
                disabled={loading !== null}
                className="px-5 py-1.5 text-sm bg-slate-700 text-white rounded font-medium hover:bg-slate-800 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                {loading === 'sending' ? (
                  <><span className="inline-block animate-spin text-xs">&#9696;</span> Sending...</>
                ) : (
                  <><MailIcon /> Send Email</>
                )}
              </button>
              <button
                onClick={() => handleGenerate(draft.step || selectedStep)}
                disabled={loading !== null}
                className="px-3 py-1.5 text-sm text-gray-600 rounded hover:bg-gray-200 disabled:opacity-50"
                title="Regenerate"
              >
                ↻ Regenerate
              </button>
            </div>
          </div>
        )}

        {/* State: No draft, ready to generate */}
        {!hasDraft && !isGenerating && (
          <div className="py-3 space-y-3">
            <div className="flex items-center gap-2">
              <button
                onClick={() => handleGenerate()}
                disabled={loading !== null}
                className="px-5 py-2 text-sm bg-slate-700 text-white rounded font-medium hover:bg-slate-800 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                <MailIcon />
                Generate {nextStepLabel.replace(/^Step \d+b?: /, '')} Email
              </button>

              {!showStepOverride && (
                <button
                  onClick={() => setShowStepOverride(true)}
                  className="text-xs text-gray-400 hover:text-gray-600"
                  title="Choose a different step"
                >
                  Change step ▾
                </button>
              )}

              {pingAllowed && currentStep && (
                <button
                  onClick={handlePing}
                  disabled={loading !== null}
                  className="px-3 py-2 text-sm text-gray-600 border border-gray-300 rounded hover:bg-gray-100 disabled:opacity-50"
                >
                  {loading === 'pinging' ? 'Sending...' : '📌 Ping'}
                </button>
              )}
            </div>

            {showStepOverride && (
              <div className="flex items-center gap-2">
                <select
                  value={selectedStep}
                  onChange={(e) => setSelectedStep(e.target.value)}
                  className="text-sm border border-gray-300 rounded px-2 py-1 bg-white"
                >
                  {STEP_OPTIONS.map(s => (
                    <option key={s.value} value={s.value}>{s.label}</option>
                  ))}
                </select>
                <button
                  onClick={() => setShowStepOverride(false)}
                  className="text-xs text-gray-400 hover:text-gray-600"
                >
                  ✕
                </button>
              </div>
            )}
          </div>
        )}

        {/* ── Accept / Reject (secondary) ── */}
        {!showDecision ? (
          <div className="flex items-center gap-3 pt-2 mt-2 border-t border-gray-100">
            <button
              onClick={() => { setShowDecision(true); setDecisionType('accept'); }}
              disabled={loading !== null}
              className="text-xs text-green-700 hover:text-green-800 font-medium disabled:opacity-50"
            >
              ✓ Accept
            </button>
            <button
              onClick={() => { setShowDecision(true); setDecisionType('reject'); }}
              disabled={loading !== null}
              className="text-xs text-red-600 hover:text-red-700 font-medium disabled:opacity-50"
            >
              ✗ Reject
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-3 pt-2 mt-2 border-t border-gray-100 bg-gray-50 -mx-3 px-3 py-2 rounded-b-md">
            <span className={`text-sm font-medium ${decisionType === 'accept' ? 'text-green-700' : 'text-red-600'}`}>
              {decisionType === 'accept' ? '✓ Accept' : '✗ Reject'} {applicantName}?
            </span>
            <label className="inline-flex items-center gap-1 text-xs text-gray-600 cursor-pointer">
              <input
                type="checkbox"
                checked={withEmail}
                onChange={(e) => setWithEmail(e.target.checked)}
                disabled={loading !== null}
              />
              Send email
            </label>
            <button
              onClick={handleDecision}
              disabled={loading !== null}
              className={`ml-auto px-3 py-1 rounded text-xs font-medium text-white ${
                decisionType === 'accept'
                  ? 'bg-green-600 hover:bg-green-700'
                  : 'bg-red-600 hover:bg-red-700'
              } disabled:opacity-50`}
            >
              {loading === 'deciding' ? 'Processing...' : 'Confirm'}
            </button>
            <button
              onClick={() => { setShowDecision(false); setDecisionType(null); }}
              className="text-xs text-gray-400 hover:text-gray-600"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ── Pipeline sub-components ── */

function PipelineNode({ label, description, active, completed }: {
  label: string;
  description?: string;
  active: boolean;
  completed: boolean;
}) {
  const dotSize = active ? 'w-2.5 h-2.5' : 'w-2 h-2';
  const dotColor = active
    ? 'bg-slate-700 ring-2 ring-slate-300'
    : completed
      ? 'bg-slate-500'
      : 'bg-gray-300';

  return (
    <div className="flex flex-col items-center gap-0.5" title={description}>
      <div className={`${dotSize} rounded-full ${dotColor} transition-all`} />
      <span className={`text-[10px] leading-none whitespace-nowrap ${
        active ? 'text-slate-700 font-semibold' : completed ? 'text-slate-500' : 'text-gray-400'
      }`}>
        {label}
      </span>
    </div>
  );
}

function PipelineConnector({ completed }: { completed: boolean }) {
  return (
    <div className={`flex-1 h-px min-w-3 ${completed ? 'bg-slate-400' : 'bg-gray-200'} mt-[-8px]`} />
  );
}

function MailIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
    </svg>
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
