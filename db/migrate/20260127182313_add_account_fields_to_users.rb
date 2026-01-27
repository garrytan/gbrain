class AddAccountFieldsToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :display_name, :string
    add_column :users, :x_handle, :string
    add_column :users, :threads_handle, :string
    add_column :users, :instagram_handle, :string
    add_column :users, :public_profile, :boolean, default: true
    add_column :users, :email_frequency, :string, default: "weekly"
  end
end
