/** A live page with its aliases, attendance metadata, and knowledge revision (`listLinkPageMetadata`). */
export interface LinkPageMetadataRow {
  slug: string;
  source_id: string;
  type: string;
  title: string;
  aliases?: unknown;
  page_aliases?: unknown;
  email?: unknown;
  emails?: unknown;
  subtype?: unknown;
  legacy_type?: unknown;
  category?: unknown;
  source_type?: unknown;
  tags?: unknown;
  knowledge_revision: string;
}
