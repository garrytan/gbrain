class AddMutedByGarrytanToBlockedAccounts < ActiveRecord::Migration[8.1]
  def change
    add_column :blocked_accounts, :muted_by_garrytan, :boolean, default: false, null: false
  end
end
