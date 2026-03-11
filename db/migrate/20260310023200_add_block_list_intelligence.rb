class AddBlockListIntelligence < ActiveRecord::Migration[8.0]
  def change
    # Intelligence columns on blocked_accounts
    add_column :blocked_accounts, :notes, :text
    add_column :blocked_accounts, :tags, :jsonb, default: [], null: false
    add_column :blocked_accounts, :tag_source, :string
    add_column :blocked_accounts, :classified_at, :datetime
    add_column :blocked_accounts, :recent_tweets, :jsonb
    add_column :blocked_accounts, :diarized_summary, :text
    add_column :blocked_accounts, :enriched_at, :datetime
    add_column :blocked_accounts, :classification_reasoning, :text

    add_index :blocked_accounts, :tags, using: :gin
    add_index :blocked_accounts, :classified_at
    add_index :blocked_accounts, :enriched_at

    # Cached member cross-reference scan results
    create_table :block_list_matches do |t|
      t.references :user, null: false, foreign_key: true
      t.references :blocked_account, null: false, foreign_key: true
      t.string :confidence, null: false
      t.string :match_type, null: false
      t.datetime :scanned_at, null: false

      t.timestamps
    end

    add_index :block_list_matches, [:user_id, :blocked_account_id], unique: true
  end
end
