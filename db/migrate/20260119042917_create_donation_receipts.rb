class CreateDonationReceipts < ActiveRecord::Migration[8.1]
  def change
    create_table :donation_receipts do |t|
      t.references :user, null: false, foreign_key: true
      t.integer :amount_cents, null: false
      t.date :donation_date, null: false
      t.string :organization_name, null: false
      t.string :status, null: false, default: "pending"

      t.timestamps
    end
    add_index :donation_receipts, :status
  end
end
