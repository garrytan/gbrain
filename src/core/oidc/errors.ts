export const OIDC_TOKEN_REJECTED_MESSAGE = 'External identity token rejected';

export class OidcConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'OidcConfigError';
  }
}

export class OidcAccessDeniedError extends Error {
  readonly code = 'oidc_access_denied';

  constructor(readonly issuer: string, readonly subjectKey: string, readonly groupCount: number) {
    super('Identity holds no mapped access grant');
    this.name = 'OidcAccessDeniedError';
  }
}

export class OidcProviderUnavailableError extends Error {
  readonly code = 'oidc_provider_unavailable';

  constructor(readonly retryAfterSeconds = 30) {
    super('External identity provider unavailable');
    this.name = 'OidcProviderUnavailableError';
  }
}
