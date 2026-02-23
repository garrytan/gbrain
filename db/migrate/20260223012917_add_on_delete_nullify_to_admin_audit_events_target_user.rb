class AddOnDeleteNullifyToAdminAuditEventsTargetUser < ActiveRecord::Migration[8.1]
  def change
    remove_foreign_key :admin_audit_events, column: :target_user_id
    add_foreign_key :admin_audit_events, :users, column: :target_user_id, on_delete: :nullify
  end
end
