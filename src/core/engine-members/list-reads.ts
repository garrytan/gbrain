export interface ListReadMembers {
  listLiveSlugSourceIds(slug: string): Promise<string[]>;
}
