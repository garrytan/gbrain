// Shared types for admin React components (AdminBar, AdminPostActions)
// Single source of truth — do not duplicate these definitions elsewhere.

export type PostStatus = 'draft' | 'scheduled' | 'published' | 'archived' | 'rejected' | 'hidden';

export type GenerationStatus =
  | 'pending' | 'manual'
  | 'generating' | 'reingesting' | 'comparing_versions'
  | 'step_1_urls' | 'step_2_discovery' | 'step_3_parallel_io' | 'step_4_generation'
  | 'phase_1_research' | 'phase_2_write' | 'phase_3_source_audit' | 'phase_3_fact_check' | 'fact_checking'
  | 'generated' | 'edited' | 'failed'
  | null;

// Statuses that indicate a generation/reingest is actively running.
// If generation_status is one of these, the UI should show progress and poll.
export const PROCESSING_STATUSES: GenerationStatus[] = [
  'generating', 'reingesting', 'comparing_versions',
  'step_1_urls', 'step_2_discovery', 'step_3_parallel_io', 'step_4_generation',
  'phase_1_research', 'phase_2_write', 'phase_3_source_audit', 'phase_3_fact_check', 'fact_checking',
];

export interface StepInfo {
  number: number;
  total: number;
  label: string;
}

export type Tier = 'quick' | 'lfg' | 'mega' | 'lfg_mega' | 'revise';
