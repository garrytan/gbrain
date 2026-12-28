/**
 * Thin re-export over src/core/net-guard.ts for GBrain Agent Relay v2 webhooks
 * and ecosystem drivers (Section 7.2). Keeps one battle-tested connect-time
 * IP-pinned client shared with OIDC without dependency inversion or drift.
 */
export {
  NET_GUARD_V2_DEFAULT_MAX_RESPONSE_BYTES,
  NET_GUARD_V2_DEFAULT_TIMEOUT_MS,
  NET_GUARD_V2_MAX_HEADER_BYTES,
  NetGuardV2Error,
  canonicalizeStrictIp,
  classifyOutboundIp,
  parseStrictCidr,
  parseStrictIpv4ToUint32,
  parseStrictIpv6ToWords,
  pinnedOutboundRequest,
  resolveAndPinOutboundTarget,
  uint32ToIpv4,
  validateOutboundUrl,
  wordsToBigInt128,
  wordsToCanonicalIpv6,
  type IpClassificationResult,
  type NetGuardV2LookupAddress,
  type NetGuardV2LookupFn,
  type NetGuardV2Policy,
  type ParsedOutboundUrl,
  type PinnedOutboundRequestOptions,
  type PinnedOutboundResponse,
  type ResolvedPinnedTarget,
} from '../core/net-guard.ts';
