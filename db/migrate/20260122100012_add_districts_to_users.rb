class AddDistrictsToUsers < ActiveRecord::Migration[8.1]
  def change
    # Multi-district lookup cache
    add_column :users, :districts, :jsonb, default: {}
    # Example: {supervisor: 8, assembly: "AD-17", senate: "SD-11", congressional: "CA-11", dccc: 17}

    # Precise coordinates for district lookups
    add_column :users, :latitude, :decimal, precision: 10, scale: 7
    add_column :users, :longitude, :decimal, precision: 10, scale: 7
  end
end
