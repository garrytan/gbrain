class AddAcceptedTosAtToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :accepted_tos_at, :datetime
  end
end
