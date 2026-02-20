class MakeUserEmailUserOptional < ActiveRecord::Migration[8.0]
  def change
    change_column_null :user_emails, :user_id, true
  end
end
