class AddDeviceIdToLoginEvents < ActiveRecord::Migration[8.1]
  def change
    add_column :login_events, :device_id, :uuid
    add_index :login_events, :device_id
  end
end
