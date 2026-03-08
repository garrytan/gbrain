class AddTargetAccountAndAltTweetsToXThreads < ActiveRecord::Migration[8.1]
  def up
    # target_account: which X account this thread posts to ("personal" = @garrytan, "org" = @garryslist)
    add_column :x_threads, :target_account, :string, null: false, default: "personal"

    # alt_tweets: cached tweets for the "other" posting mode (auto ↔ manual swap)
    add_column :x_threads, :alt_tweets, :jsonb

    # Drop the one-active-thread-per-post constraint to allow multiple threads per post
    remove_index :x_threads, name: "idx_x_threads_one_active_per_post"

    # Query support for listing threads by post + account
    add_index :x_threads, [:post_id, :target_account]
  end

  def down
    remove_index :x_threads, [:post_id, :target_account]

    # Dedup before re-creating unique index: keep newest non-failed thread per post
    execute <<~SQL
      UPDATE x_threads
      SET generation_status = 'failed',
          last_error = 'Deduplicated during rollback'
      WHERE id NOT IN (
        SELECT DISTINCT ON (post_id) id
        FROM x_threads
        WHERE generation_status != 'failed' OR generation_status IS NULL
        ORDER BY post_id, created_at DESC
      )
      AND (generation_status != 'failed' OR generation_status IS NULL)
    SQL

    add_index :x_threads, :post_id,
      unique: true,
      where: "generation_status != 'failed'",
      name: "idx_x_threads_one_active_per_post"

    remove_column :x_threads, :alt_tweets
    remove_column :x_threads, :target_account
  end
end
