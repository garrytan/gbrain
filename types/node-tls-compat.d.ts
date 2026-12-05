// gbrain v0.60.806.0+ calls `tls.getCACertificates` (Node 22.15+, Bun 1.4), which the hoisted
// @types/node 18 lacks, and bun-types 1.4.2's `declare module "node:tls"` references an unqualified
// `TLSSocket` that otherwise resolves to an error type and prevents narrowing after `tls.connect(...)`.
import type { TLSSocket as NodeTlsSocket } from 'tls';

declare module 'tls' {
  export function getCACertificates(type?: 'default' | 'system' | 'bundled' | 'extra'): readonly string[];
}

declare module 'node:tls' {
  export type TLSSocket = NodeTlsSocket;
  export function getCACertificates(type?: 'default' | 'system' | 'bundled' | 'extra'): readonly string[];
}
