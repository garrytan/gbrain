class CreateAdminAuditEvents < ActiveRecord::Migration[8.1]
  def change
    create_table :admin_audit_events do |t|
      t.references :admin_user, null: false, foreign_key: { to_table: :users }
      t.references :target_user, foreign_key: { to_table: :users }
      t.string :action, null: false
      t.string :target_type
      t.bigint :target_id
      t.jsonb :metadata, default: {}
      t.string :ip_address
      t.timestamps
    end

    add_index :admin_audit_events, :action
    add_index :admin_audit_events, [:target_type, :target_id]
  end
end
