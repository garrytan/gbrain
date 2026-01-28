class DropFocusAreasAndFocusDistricts < ActiveRecord::Migration[8.1]
  def change
    drop_table :focus_areas
    drop_table :focus_districts
  end
end
