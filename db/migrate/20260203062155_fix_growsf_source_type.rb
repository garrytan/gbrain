class FixGrowsfSourceType < ActiveRecord::Migration[8.1]
  def up
    # Fix invalid 'growsf' source_type values - should be 'article'
    # These were created by GrowsfScraperService which incorrectly used :growsf
    execute <<~SQL
      UPDATE content_sources
      SET source_type = 'article'
      WHERE source_type = 'growsf'
    SQL

    # Fix blog_post source_type for external URLs
    # :blog_post should only be used for our own garryslist.org posts
    # TweetUrlCrawler was incorrectly defaulting to :blog_post for all external URLs
    execute <<~SQL
      UPDATE content_sources
      SET source_type = 'article'
      WHERE source_type = 'blog_post'
        AND source_url NOT LIKE '%garryslist.org%'
    SQL
  end

  def down
    # Intentionally not reversible - these were data corruption bugs
  end
end
