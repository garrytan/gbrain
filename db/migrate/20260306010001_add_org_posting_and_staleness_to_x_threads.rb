class AddOrgPostingAndStalenessToXThreads < ActiveRecord::Migration[8.0]
  def up
    # Org posting columns
    add_column :x_threads, :post_to_org, :boolean, default: true
    add_column :x_threads, :org_root_tweet_id, :string
    add_column :x_threads, :org_posted_at, :datetime
    add_column :x_threads, :org_status, :string
    add_column :x_threads, :org_last_error, :text

    # Staleness tracking (content hash for Phase 4 auto-generation)
    add_column :x_threads, :source_content_hash, :string

    # Deduplicate before adding unique partial index: keep newest non-failed
    # XThread per post_id, mark older duplicates as failed
    execute <<~SQL
      UPDATE x_threads
      SET generation_status = 'failed',
          last_error = 'Deduplicated by migration: older duplicate for same post'
      WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY post_id
            ORDER BY created_at DESC
          ) AS rn
          FROM x_threads
          WHERE generation_status != 'failed' OR generation_status IS NULL
        ) ranked
        WHERE rn > 1
      )
    SQL

    # Race condition guard: only one non-failed XThread per post
    add_index :x_threads, :post_id,
      unique: true,
      where: "generation_status != 'failed'",
      name: "idx_x_threads_one_active_per_post"
  end

  def down
    remove_index :x_threads, name: "idx_x_threads_one_active_per_post"
    remove_column :x_threads, :source_content_hash
    remove_column :x_threads, :org_last_error
    remove_column :x_threads, :org_status
    remove_column :x_threads, :org_posted_at
    remove_column :x_threads, :org_root_tweet_id
    remove_column :x_threads, :post_to_org
  end
end
