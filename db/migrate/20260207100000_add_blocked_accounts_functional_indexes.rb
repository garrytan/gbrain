class AddBlockedAccountsFunctionalIndexes < ActiveRecord::Migration[8.0]
  def change
    add_index :blocked_accounts, "LOWER(username)", name: "index_blocked_accounts_on_lower_username"
    add_index :blocked_accounts, "LOWER(TRIM(display_name))", name: "index_blocked_accounts_on_lower_display_name"
  end
end
