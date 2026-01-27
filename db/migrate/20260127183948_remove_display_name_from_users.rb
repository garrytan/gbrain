class RemoveDisplayNameFromUsers < ActiveRecord::Migration[8.1]
  def change
    remove_column :users, :display_name, :string
  end
end
