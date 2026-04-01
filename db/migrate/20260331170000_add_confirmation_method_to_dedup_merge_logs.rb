class AddConfirmationMethodToDedupMergeLogs < ActiveRecord::Migration[8.0]
  def change
    add_column :dedup_merge_logs, :confirmation_method, :string
  end
end
