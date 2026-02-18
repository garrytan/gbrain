class AddBlockedAtToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :blocked_at, :datetime
    add_column :users, :blocked_by_id, :bigint
    add_index :users, :blocked_at, where: "blocked_at IS NOT NULL", name: "index_users_on_blocked"
    add_foreign_key :users, :users, column: :blocked_by_id
  end
end
