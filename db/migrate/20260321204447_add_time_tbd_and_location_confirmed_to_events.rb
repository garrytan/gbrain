class AddTimeTbdAndLocationConfirmedToEvents < ActiveRecord::Migration[8.1]
  def change
    add_column :events, :time_tbd, :boolean, default: false, null: false
    add_column :events, :location_confirmed, :boolean, default: false, null: false

    reversible do |dir|
      dir.up do
        # Existing events with a location are assumed to have full addresses
        execute <<~SQL
          UPDATE events SET location_confirmed = TRUE WHERE location IS NOT NULL AND location != ''
        SQL
      end
    end
  end
end
