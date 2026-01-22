class AddSupervisorDistrictToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :supervisor_district, :integer
  end
end
