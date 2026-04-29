class CreateXPostIngestions < ActiveRecord::Migration[8.0]
  # Schema D: per-newsroom pipeline state for X tweet ingestion.
  #
  # XPost is a cache of the upstream tweet (one row per tweet_id). Per-newsroom
  # independent pipelines need N pipeline states per tweet — one per
  # subscribing newsroom. This join table holds that state.
  #
  # ProcessJob will operate on (xpost, newsroom) and read/write state from
  # the matching XPostIngestion row in a follow-up commit (Code C).

  # `if_not_exists` is belt-and-suspenders for dev DBs that may have the
  # table from prior in-progress branches. The migration itself runs in a
  # DDL transaction so a fresh prod attempt is naturally atomic.
  def change
    create_table :x_post_ingestions, if_not_exists: true do |t|
      t.references :x_post, null: false, foreign_key: true
      t.references :newsroom, null: false, foreign_key: true
      t.references :content_source, foreign_key: true
      t.references :content_bundle, foreign_key: true
      t.references :post, foreign_key: true
      t.string  :processing_step
      t.text    :processing_error
      t.datetime :processing_attempted_at
      t.datetime :bundle_created_at
      t.datetime :post_generated_at
      t.boolean :can_retry, default: true, null: false
      t.string  :degraded_reason
      t.jsonb   :degraded_details
      t.timestamps
    end

    add_index :x_post_ingestions, [:x_post_id, :newsroom_id],
              unique: true, if_not_exists: true
    add_index :x_post_ingestions, :processing_step, if_not_exists: true
  end
end
