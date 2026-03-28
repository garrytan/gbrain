class AddCanBecomeRootContentSourceToXAccounts < ActiveRecord::Migration[8.1]
  def up
    add_column :x_accounts, :can_become_root_content_source, :boolean, default: false, null: false
    XAccount.where(is_garry: true).update_all(can_become_root_content_source: true)
  end

  def down
    remove_column :x_accounts, :can_become_root_content_source
  end
end
