class CreateUsers < ActiveRecord::Migration[8.1]
  def change
    create_table :users do |t|
      t.string :email_address, null: false
      t.string :password_digest
      t.string :name

      # OAuth fields
      t.string :provider
      t.string :uid

      # Verification status: unverified, pending_review, verified
      t.string :verification_status, null: false, default: "unverified"

      # Admin flag
      t.boolean :admin, null: false, default: false

      t.timestamps
    end
    add_index :users, :email_address, unique: true
    add_index :users, [:provider, :uid], unique: true, where: "provider IS NOT NULL AND uid IS NOT NULL"
  end
end
