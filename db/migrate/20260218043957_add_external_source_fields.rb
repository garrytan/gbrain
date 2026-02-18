class AddExternalSourceFields < ActiveRecord::Migration[8.1]
  def change
    add_column :people, :vote_smart_id, :integer
    add_column :people, :interest_group_ratings, :jsonb, default: {}
    add_index :people, :vote_smart_id, unique: true

    add_column :elections, :ca_sos_race_ids, :jsonb, default: {}
    add_column :elections, :reporting_pct, :decimal, precision: 5, scale: 2
    add_column :elections, :last_synced_at, :datetime
  end
end
