export interface C1PrivacyMembers {
  readLiveAccessTokenScope(id: string): Promise<{ reads_unscoped: unknown; created_at: unknown } | null>;
  readLabelGuardTiers(pageId: number): Promise<{ owner_set: string | null; priors: (string | null)[] }>;
}
