class AddCanonicalEmailIndexes < ActiveRecord::Migration[8.0]
  disable_ddl_transaction!

  def change
    add_index :users, :canonical_email, unique: true, algorithm: :concurrently
    add_index :linked_emails, :canonical_email, unique: true, algorithm: :concurrently
    change_column_null :users, :canonical_email, false
    change_column_null :linked_emails, :canonical_email, false
  end
end
