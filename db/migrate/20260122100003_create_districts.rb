class CreateDistricts < ActiveRecord::Migration[8.1]
  def change
    create_table :districts do |t|
      t.references :jurisdiction, null: false, foreign_key: true
      t.string :district_type, null: false  # supervisor, assembly, senate, congressional, dccc, bart, school_board
      t.string :code, null: false           # "D8", "AD-17", "SD-11", "CA-11"
      t.integer :number
      t.string :name                        # "District 8", "Assembly District 17"
      t.geometry :boundary, srid: 4326, geographic: true  # PostGIS for point-in-polygon
      t.jsonb :metadata, default: {}

      t.timestamps
    end

    add_index :districts, [:jurisdiction_id, :district_type, :code], unique: true
    add_index :districts, :boundary, using: :gist
  end
end
