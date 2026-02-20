class CreateStoryChannelsAndFixStoryPosts < ActiveRecord::Migration[8.0]
  def up
    # Clean up ghost migration version from reverted stories-v1 (PR #118)
    execute "DELETE FROM schema_migrations WHERE version = '20260218000000'"

    # Restore story_channels table (lost in stories-v1 revert → v1.1 merge)
    unless table_exists?(:story_channels)
      create_table :story_channels do |t|
        t.references :story, null: false, foreign_key: true
        t.references :channel, null: false, foreign_key: true
        t.timestamps
      end
    end

    unless index_exists?(:story_channels, [:story_id, :channel_id], name: "idx_story_channels_unique")
      add_index :story_channels, [:story_id, :channel_id], unique: true, name: "idx_story_channels_unique"
    end

    # Restore unique index on story_posts (also lost in the merge)
    unless index_exists?(:story_posts, [:story_id, :post_id], name: "idx_story_posts_unique")
      add_index :story_posts, [:story_id, :post_id], unique: true, name: "idx_story_posts_unique"
    end
  end

  def down
    remove_index :story_posts, name: "idx_story_posts_unique", if_exists: true
    drop_table :story_channels, if_exists: true
  end
end
