class RenameNewsToArticleSourceType < ActiveRecord::Migration[8.0]
  def up
    # Consolidate source_type values: news, substack → article
    execute <<~SQL
      UPDATE content_sources
      SET source_type = 'article'
      WHERE source_type IN ('news', 'substack')
    SQL

    # Also update publications that reference news type
    execute <<~SQL
      UPDATE publications
      SET source_type = 'article'
      WHERE source_type = 'news'
    SQL
  end

  def down
    # Can't perfectly reverse - just leave as article
    # Original distinction (news vs substack) is lost
  end
end
