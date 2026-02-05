class CreateMemberships < ActiveRecord::Migration[8.1]
  def change
    create_table :memberships do |t|
      t.references :user, null: false, foreign_key: true, index: { unique: true }

      # Application questions
      t.string :location
      t.text :civic_issues
      t.text :civic_engagement
      t.text :why_join
      t.string :referral_source

      # Status
      t.string :status, null: false, default: "applied"
      t.string :membership_type, null: false, default: "standard"
      t.string :activation_source

      # Timestamps
      t.datetime :applied_at
      t.datetime :approved_at
      t.datetime :activated_at
      t.datetime :expires_at
      t.datetime :rejected_at

      t.timestamps
    end

    add_index :memberships, :status
  end
end
