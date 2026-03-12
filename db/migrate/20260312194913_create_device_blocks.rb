class CreateDeviceBlocks < ActiveRecord::Migration[8.1]
  def change
    create_table :device_blocks do |t|
      t.uuid :device_id, null: false
      t.integer :block_type, default: 0, null: false
      t.text :reason
      t.bigint :blocked_by_id, null: false
      t.datetime :expires_at

      t.timestamps
    end

    add_index :device_blocks, [:device_id, :block_type], unique: true
    add_foreign_key :device_blocks, :users, column: :blocked_by_id
  end
end
