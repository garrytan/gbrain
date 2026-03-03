class AddEventNotificationsToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :event_notifications, :boolean, default: true, null: false
  end
end
