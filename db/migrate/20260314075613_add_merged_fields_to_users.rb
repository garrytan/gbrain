class AddMergedFieldsToUsers < ActiveRecord::Migration[8.1]
  def change
    add_reference :users, :merged_into, foreign_key: { to_table: :users }, null: true
    add_column :users, :merged_at, :datetime
  end
end
