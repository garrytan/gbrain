const RELATIVE_EXPIRES_AT = new Date(Date.now() + 86_400_000).toISOString();

export const goodWatch = {
  event: 'gbrain.job.finished',
  expiresAt: RELATIVE_EXPIRES_AT,
};

// expiry-clock-ok: pure serialization vector, never compared to wall clock
export const annotatedFixture = {
  expires_at: '2026-12-21T22:40:00.000Z',
};
