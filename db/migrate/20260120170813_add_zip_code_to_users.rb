class AddZipCodeToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :zip_code, :string
  end
end
