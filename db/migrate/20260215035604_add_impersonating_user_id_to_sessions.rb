class AddImpersonatingUserIdToSessions < ActiveRecord::Migration[8.1]
  def change
    add_column :sessions, :impersonating_user_id, :bigint
    add_foreign_key :sessions, :users, column: :impersonating_user_id, on_delete: :nullify
  end
end
