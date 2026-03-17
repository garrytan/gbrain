class AddElectedOfficialToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :elected_official, :boolean, default: false, null: false
    add_column :users, :elected_official_description, :text
  end
end
