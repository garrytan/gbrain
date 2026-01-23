class CreateXAccounts < ActiveRecord::Migration[8.1]
  def change
    create_table :x_accounts do |t|
      t.string :username, null: false
      t.string :user_id
      t.string :display_name
      t.references :organization, foreign_key: true
      t.boolean :is_garry, default: false
      t.boolean :active, default: true
      t.string :last_tweet_id
      t.datetime :last_synced_at
      t.jsonb :metadata, default: {}

      t.timestamps
    end

    add_index :x_accounts, :username, unique: true
    add_index :x_accounts, :active
    add_index :x_accounts, :is_garry
  end
end
