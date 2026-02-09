class CreateBlockedAccounts < ActiveRecord::Migration[8.1]
  def change
    create_table :blocked_accounts do |t|
      t.string :x_user_id, null: false
      t.string :username
      t.string :display_name
      t.text :bio
      t.string :profile_image_url
      t.jsonb :public_metrics, default: {}
      t.boolean :blocked_by_garrytan, default: true, null: false
      t.string :hydration_status, default: "pending", null: false
      t.datetime :hydrated_at
      t.jsonb :metadata, default: {}

      t.timestamps
    end

    add_index :blocked_accounts, :x_user_id, unique: true
    add_index :blocked_accounts, :username
    add_index :blocked_accounts, :display_name
    add_index :blocked_accounts, :hydration_status
  end
end
