class CreateXPosts < ActiveRecord::Migration[8.1]
  def change
    create_table :x_posts do |t|
      # Tweet identity
      t.string :tweet_id, null: false
      t.string :author_username, null: false
      t.string :author_id  # X user ID
      t.text :text, null: false
      t.datetime :tweeted_at, null: false
      t.jsonb :raw_api_response, null: false, default: {}

      # Which tracked account's timeline this came from (null = discovered via relationship)
      t.references :x_account, foreign_key: true

      # Relationships to other tweets (for caching quoted/reposted content)
      t.references :reposted, foreign_key: { to_table: :x_posts }
      t.references :quoted, foreign_key: { to_table: :x_posts }
      t.references :in_reply_to, foreign_key: { to_table: :x_posts }

      # Thread grouping
      t.string :conversation_id

      # Classification (batch processed)
      t.boolean :garrylist_worthy
      t.string :classification_category
      t.text :classification_reasoning
      t.datetime :classified_at

      # Pipeline progress tracking
      t.datetime :bundle_created_at
      t.datetime :post_generated_at

      # Links to downstream records
      t.references :content_source, foreign_key: true
      t.references :content_bundle, foreign_key: true
      t.references :post, foreign_key: true

      t.timestamps
    end

    # Primary lookups
    add_index :x_posts, :tweet_id, unique: true
    add_index :x_posts, [:author_username, :tweeted_at]
    add_index :x_posts, [:x_account_id, :tweeted_at]
    add_index :x_posts, :conversation_id

    # Classification queries
    add_index :x_posts, [:x_account_id, :classified_at],
              where: "x_account_id IS NOT NULL",
              name: "idx_eligible_unclassified"

    # Worthy tweets without bundles
    add_index :x_posts, [:garrylist_worthy, :content_bundle_id],
              where: "garrylist_worthy = true AND content_bundle_id IS NULL",
              name: "idx_worthy_needs_bundle"
  end
end
