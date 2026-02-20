class AddDiscoveredAndForceResetToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :discovered_via, :string
    add_column :users, :discovered_at, :datetime
    add_column :users, :force_password_reset, :boolean, default: false, null: false
  end
end
