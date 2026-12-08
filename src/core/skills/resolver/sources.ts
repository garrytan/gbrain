/** Thin wrapper over @gskills/core/resolver/sources plus gbrain's bundled skills source. */
export * from '@gskills/core/resolver/sources';
export { gbrainBundledSource as readBundledSource } from './host.ts';
