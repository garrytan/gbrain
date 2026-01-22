class EnhanceRaces < ActiveRecord::Migration[8.1]
  def change
    # Add new columns to existing races table
    add_reference :races, :office, foreign_key: true
    add_reference :races, :district, foreign_key: true
    add_reference :races, :primary_race, foreign_key: { to_table: :races }

    add_column :races, :status, :string  # filing_open, upcoming, counting, completed, certified, canceled
    add_column :races, :is_special, :boolean, default: false
    add_column :races, :is_recall, :boolean, default: false
    add_column :races, :is_runoff, :boolean, default: false
    add_column :races, :total_votes, :integer
    add_column :races, :results, :jsonb, default: {}  # {winner_id, rounds: [...] for RCV}
    add_column :races, :verified, :boolean, default: false
    add_column :races, :sources, :jsonb, default: []  # ["https://sfelections.org/..."]

    add_index :races, [:election_id, :office_id, :district_id], unique: true, where: "office_id IS NOT NULL"
  end
end
