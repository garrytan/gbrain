class AddCanonicalEmailIndexes < ActiveRecord::Migration[8.0]
  disable_ddl_transaction!

  def change
    # Drop INVALID index left by failed concurrent creation (if any)
    remove_index :users, :canonical_email, if_exists: true, algorithm: :concurrently

    # Partial unique index — blocked/merged users are dead records and may share
    # canonical_email with the active account.
    add_index :users, :canonical_email, unique: true, algorithm: :concurrently,
              where: "blocked_at IS NULL AND merged_at IS NULL"

    add_index :linked_emails, :canonical_email, unique: true, algorithm: :concurrently
    change_column_null :users, :canonical_email, false
    change_column_null :linked_emails, :canonical_email, false
  end
end
