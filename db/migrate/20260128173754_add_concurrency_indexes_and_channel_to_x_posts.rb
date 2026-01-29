class AddConcurrencyIndexesAndChannelToXPosts < ActiveRecord::Migration[8.1]
  def up
    # RISK 2: Prevent duplicate ContentBundleItems (same source in same bundle)
    add_index :content_bundle_items, [:content_bundle_id, :content_source_id],
      unique: true,
      name: "idx_bundle_items_unique_source"

    # RISK 3: Prevent duplicate ContentMedia for same source + URL
    # Soft-delete duplicates (set deleted_at) to avoid FK violations.
    # The unique partial index only covers WHERE deleted_at IS NULL, so
    # soft-deleting is sufficient.
    execute <<~SQL
      UPDATE content_media
      SET deleted_at = NOW()
      WHERE deleted_at IS NULL
      AND original_url IS NOT NULL
      AND id NOT IN (
        SELECT MIN(id)
        FROM content_media
        WHERE deleted_at IS NULL AND original_url IS NOT NULL
        GROUP BY content_source_id, original_url
      )
    SQL

    add_index :content_media, [:content_source_id, :original_url],
      unique: true,
      where: "deleted_at IS NULL AND original_url IS NOT NULL",
      name: "idx_content_media_unique_source_url"

    # RISK 4: One post per content bundle
    # Clean up any duplicate posts per bundle (keep the newest).
    # Must delete dependent records first (permaslugs, post_classifications,
    # x_posts references, comments, action_text).
    duplicate_post_ids_sql = <<~SQL
      SELECT id FROM posts
      WHERE content_bundle_id IS NOT NULL
      AND id NOT IN (
        SELECT MAX(id)
        FROM posts
        WHERE content_bundle_id IS NOT NULL
        GROUP BY content_bundle_id
      )
    SQL

    # Clear FK references from x_posts
    execute "UPDATE x_posts SET post_id = NULL WHERE post_id IN (#{duplicate_post_ids_sql})"
    # Delete dependent records
    execute "DELETE FROM permaslugs WHERE post_id IN (#{duplicate_post_ids_sql})"
    execute "DELETE FROM post_classifications WHERE post_id IN (#{duplicate_post_ids_sql})"
    execute "DELETE FROM comments WHERE post_id IN (#{duplicate_post_ids_sql})"
    execute "DELETE FROM action_text_rich_texts WHERE record_type = 'Post' AND record_id IN (#{duplicate_post_ids_sql})"
    # Now safe to delete the duplicate posts
    execute "DELETE FROM posts WHERE id IN (#{duplicate_post_ids_sql})"

    add_index :posts, :content_bundle_id,
      unique: true,
      where: "content_bundle_id IS NOT NULL",
      name: "idx_posts_unique_bundle"

    # Channel-based classification: XPost gets channel_id
    add_reference :x_posts, :channel, foreign_key: true, null: true
  end

  def down
    remove_index :content_bundle_items, name: "idx_bundle_items_unique_source"
    remove_index :content_media, name: "idx_content_media_unique_source_url"
    remove_index :posts, name: "idx_posts_unique_bundle"
    remove_reference :x_posts, :channel
  end
end
