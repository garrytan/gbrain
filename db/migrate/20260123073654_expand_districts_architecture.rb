class ExpandDistrictsArchitecture < ActiveRecord::Migration[8.1]
  def change
    # Add location history for tracking moves and redistricting
    add_column :users, :location_history, :jsonb, default: []

    # Add flexible primary district fields (replaces SF-specific supervisor_district)
    add_column :users, :primary_district_type, :string  # e.g., "sf_supervisor", "oakland_city_council"
    add_column :users, :primary_district_code, :string  # e.g., "8", "D3"

    # Add jurisdiction context for non-SF/CA users
    add_column :users, :country, :string, default: "US"
    add_column :users, :county, :string

    # Migrate existing supervisor_district data to new structure
    reversible do |dir|
      dir.up do
        execute <<-SQL
          UPDATE users
          SET primary_district_type = 'sf_supervisor',
              primary_district_code = supervisor_district::text,
              country = 'US',
              county = 'San Francisco'
          WHERE supervisor_district IS NOT NULL
        SQL
      end
    end

    # Add index for district lookups
    add_index :users, [:primary_district_type, :primary_district_code]
  end
end
