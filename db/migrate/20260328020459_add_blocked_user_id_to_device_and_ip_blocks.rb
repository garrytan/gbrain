class AddBlockedUserIdToDeviceAndIpBlocks < ActiveRecord::Migration[8.0]
  def change
    add_column :device_blocks, :blocked_user_id, :bigint
    add_index :device_blocks, :blocked_user_id
    add_foreign_key :device_blocks, :users, column: :blocked_user_id

    add_column :ip_blocks, :blocked_user_id, :bigint
    add_index :ip_blocks, :blocked_user_id
    add_foreign_key :ip_blocks, :users, column: :blocked_user_id
  end
end
