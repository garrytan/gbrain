class AddRaceTypeToRaces < ActiveRecord::Migration[8.1]
  def change
    add_column :races, :race_type, :string, default: "general"

    # Backfill from existing boolean flags
    reversible do |dir|
      dir.up do
        execute <<~SQL
          UPDATE races SET race_type = 'special' WHERE is_special = true;
          UPDATE races SET race_type = 'runoff' WHERE is_runoff = true;
          UPDATE races SET race_type = 'recall' WHERE is_recall = true;
        SQL
      end
    end

    remove_column :races, :is_special, :boolean, default: false
    remove_column :races, :is_runoff, :boolean, default: false
    remove_column :races, :is_recall, :boolean, default: false
  end
end
