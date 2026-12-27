export {
  OIDC_TOKEN_REJECTED_MESSAGE,
  OidcAccessDeniedError,
  OidcConfigError,
  OidcProviderUnavailableError,
} from './errors.ts';

export {
  OIDC_ALLOWED_ALGORITHMS,
  OIDC_DEFAULT_SCOPES,
  OIDC_MAX_CONFIG_BYTES,
  OIDC_SCOPE_TOKEN_RE,
  normalizeOidcRawConfig,
  oidcHttpsUrl,
  parseOidcConfigJson,
  validateOidcConfigObject,
  type OidcAlgorithm,
  type OidcConfig,
  type OidcMapping,
  type ParseOidcConfigOptions,
} from './config.ts';

export {
  OIDC_MAX_TOKEN_LENGTH,
  compileJwkSigningKey,
  decodeJsonObject,
  keyMatchesAlg,
  parseUnverifiedJwt,
  verifyJwsSignature,
  type CompiledSigningKey,
} from './jwt.ts';

export {
  JWKS_TTL_MS,
  MAX_COMPILED_KEYS,
  MAX_RAW_JWKS_ENTRIES,
  MAX_STALE_KEYS_MS,
  META_TTL_MS,
  MIN_REFETCH_MS,
  OIDC_MAX_RESPONSE_BYTES,
  OidcDiscoveryCache,
  oidcJsonResponse,
  type OidcDiscoveryMetadata,
  type OidcDiscoveryOptions,
  type OidcHttpsFetchFn,
  type OidcHttpsFetchOptions,
  type OidcHttpsFetchResponse,
} from './discovery.ts';

export {
  ExternalOidcVerifier,
  MAX_UNKEYED_CANDIDATES,
  OIDC_MAX_GROUPS,
  USERINFO_CACHE_MAX_ENTRIES,
  USERINFO_MAX_INFLIGHT,
  computeOidcActorTag,
  computeOidcSubjectKey,
  extractGroupsFromObject,
  matchWildcardLinear,
  type VerifiedOidcIdentity,
} from './verifier.ts';

export {
  OIDC_ALLOWED_SCOPES,
  REQUIRED_OIDC_CLIENT_COLUMNS,
  evaluateOidcClientTemplateEligibility,
  inspectOidcClientStartupWarnings,
  readOauthClientTyped,
  verifyMappedClient,
  type ExternalOidcIdentity,
  type OidcClientEligibilityResult,
  type OidcGrantEngine,
  type OidcProjectedAuth,
  type VerifiedOidcGrantInput,
  type VerifyMappedClientOptions,
} from './grant-projection.ts';
