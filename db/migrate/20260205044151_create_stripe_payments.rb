class CreateStripePayments < ActiveRecord::Migration[8.1]
  def change
    create_table :stripe_payments do |t|
      t.references :user, null: false, foreign_key: true
      t.string :stripe_session_id, null: false
      t.string :stripe_payment_intent_id
      t.integer :amount_cents, null: false
      t.string :status, null: false, default: "pending"

      t.timestamps
    end

    add_index :stripe_payments, :stripe_session_id, unique: true
  end
end
