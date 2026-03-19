class CreateIdentityBlocks < ActiveRecord::Migration[8.0]
  def change
    create_table :identity_blocks do |t|
      t.string :value, null: false
      t.integer :block_type, null: false, default: 0
      t.text :reason
      t.references :blocked_by, null: false, foreign_key: { to_table: :users }
      t.timestamps
    end

    add_index :identity_blocks, [:value, :block_type], unique: true
    add_check_constraint :identity_blocks, "block_type IN (0, 1)", name: "chk_identity_blocks_block_type"

    add_column :applicant_screenings, :identity_block_matches, :jsonb, default: []
  end
end
