/**
 * Shared Sentry initialization for all React IIFE bundles.
 *
 * Each React component is built as a separate esbuild bundle, so this module
 * is duplicated N times. We use a window guard to ensure Sentry.init() runs
 * exactly once, regardless of how many bundles load.
 *
 * The DSN is passed from the server via a <meta name="sentry-dsn"> tag,
 * which is only rendered in production/staging. In development, Sentry
 * is not initialized and captureException is a no-op.
 */
import * as Sentry from '@sentry/react';

declare global {
  interface Window {
    __sentryInitialized?: boolean;
  }
}

if (!window.__sentryInitialized) {
  const dsnMeta = document.querySelector('meta[name="sentry-dsn"]');
  const dsn = dsnMeta?.getAttribute('content');

  if (dsn) {
    const envMeta = document.querySelector('meta[name="sentry-environment"]');
    const environment = envMeta?.getAttribute('content') || 'production';

    Sentry.init({
      dsn,
      environment,
      // Only capture errors, no performance tracing on the frontend
      // (backend already does traces_sampler)
      tracesSampleRate: 0,
      // Don't send in local dev even if DSN somehow leaks
      enabled: environment !== 'development',
    });
    window.__sentryInitialized = true;
  }
}

export { Sentry };
