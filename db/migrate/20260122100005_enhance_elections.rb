class EnhanceElections < ActiveRecord::Migration[8.1]
  def change
    # Add new columns to existing elections table
    add_reference :elections, :jurisdiction, foreign_key: true
    add_column :elections, :election_type, :string  # general, primary, special, runoff, recall
    add_column :elections, :early_voting_end, :date
    add_column :elections, :metadata, :jsonb, default: {}

    add_index :elections, [:jurisdiction_id, :date, :election_type], unique: true, where: "jurisdiction_id IS NOT NULL"
  end
end
