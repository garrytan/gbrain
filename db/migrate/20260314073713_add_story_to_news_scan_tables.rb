class AddStoryToNewsScanTables < ActiveRecord::Migration[8.1]
  def change
    # story_id on news_scans: nil = channel scan (existing), set = story-targeted scan
    add_reference :news_scans, :story, null: true, foreign_key: true

    # story_id on news_scan_clusters: nil = channel-sourced cluster, set = story-targeted cluster
    add_reference :news_scan_clusters, :story, null: true, foreign_key: true

    # story_id on news_scan_articles: nil = channel-sourced article, set = story-targeted article
    add_reference :news_scan_articles, :story, null: true, foreign_key: true

    # Make channel_id optional on articles and clusters (story scans are cross-channel)
    change_column_null :news_scan_articles, :channel_id, true
    change_column_null :news_scan_clusters, :channel_id, true
  end
end
