class CreateTweetLinks < ActiveRecord::Migration[8.1]
  def change
    create_table :tweet_links do |t|
      t.references :tweet, null: false, foreign_key: { to_table: :content_sources }
      t.references :linked_content, null: false, foreign_key: { to_table: :content_sources }
      t.references :x_account, null: false, foreign_key: true

      t.integer :sentiment, default: 0  # -1 negative, 0 neutral, 1 positive
      t.text :commentary
      t.float :sentiment_confidence

      t.timestamps
    end

    add_index :tweet_links, [:linked_content_id, :x_account_id], unique: true
  end
end
