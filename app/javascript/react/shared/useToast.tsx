import React, { useState, useCallback } from 'react';

export function useToast(duration = 2500) {
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), duration);
  }, [duration]);

  return { toast, showToast } as const;
}

export function Toast({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="fixed bottom-5 right-5 bg-green-800 text-white px-5 py-2.5 rounded-md text-sm z-[9999] flex items-center gap-2">
      <span className="text-base">&#10003;</span> {message}
    </div>
  );
}
