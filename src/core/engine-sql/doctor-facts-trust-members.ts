/** Doctor reads that retain statement-deadline bounds after moving out of raw SQL. */
export const DOCTOR_FACTS_TRUST_MEMBERS: readonly string[] = [
  'countConversationPipelinePages', 'listPersistentWriterContention', 'countRowTrustTiers',
  'countLegacyUnknownBySource', 'listTrustColumns', 'listTrustClaimTargets', 'countClaimLiftedRows',
  // purged_page_facts: the fact counts this check sent through the doctor's executeRaw on master.
  'countPurgedPageFacts',
];
