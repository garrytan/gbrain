class AddCanonicalEmailColumns < ActiveRecord::Migration[8.0]
  def change
    add_column :users, :canonical_email, :string
    add_column :linked_emails, :canonical_email, :string
  end
end
