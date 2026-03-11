import React, { useState } from 'react';

interface DecisionBarProps {
  csrfToken: string;
  membershipId: number;
  decideUrl: string;
  onDecided: (status: string) => void;
  disabled?: boolean;
}

export function DecisionBar({ csrfToken, membershipId, decideUrl, onDecided, disabled }: DecisionBarProps) {
  const [decision, setDecision] = useState<'accept' | 'reject' | null>(null);
  const [withEmail, setWithEmail] = useState(true);
  const [loading, setLoading] = useState(false);

  const handleConfirm = async () => {
    if (!decision) return;
    setLoading(true);
    try {
      const url = decideUrl.replace(':id', String(membershipId));
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ decision, with_email: withEmail })
      });
      const data = await res.json();
      onDecided(data.status);
      setDecision(null);
    } catch (e) {
      console.error('[DecisionBar] Error:', e);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex items-center gap-3 px-3 py-2 bg-gray-50 border-b border-gray-200 text-sm">
      <label className="inline-flex items-center gap-1 cursor-pointer">
        <input
          type="radio"
          name="decision"
          checked={decision === 'accept'}
          onChange={() => setDecision('accept')}
          disabled={disabled || loading}
          className="text-green-600"
        />
        <span className="text-green-700 font-medium">Accept</span>
      </label>

      <label className="inline-flex items-center gap-1 cursor-pointer">
        <input
          type="radio"
          name="decision"
          checked={decision === 'reject'}
          onChange={() => setDecision('reject')}
          disabled={disabled || loading}
          className="text-red-600"
        />
        <span className="text-red-700 font-medium">Reject</span>
      </label>

      {decision && (
        <>
          <label className="inline-flex items-center gap-1 text-gray-600 cursor-pointer ml-2">
            <input
              type="checkbox"
              checked={withEmail}
              onChange={(e) => setWithEmail(e.target.checked)}
              disabled={loading}
            />
            Send {decision === 'accept' ? 'welcome' : 'rejection'} email
          </label>

          <button
            onClick={handleConfirm}
            disabled={loading}
            className={`ml-auto px-3 py-1 rounded text-sm font-medium text-white ${
              decision === 'accept'
                ? 'bg-green-600 hover:bg-green-700'
                : 'bg-red-600 hover:bg-red-700'
            } disabled:opacity-50`}
          >
            {loading ? 'Processing...' : `Confirm ${decision === 'accept' ? 'Accept' : 'Reject'}`}
          </button>
        </>
      )}
    </div>
  );
}
