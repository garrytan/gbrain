class AddMeasuresCreatedToBallotpediaImports < ActiveRecord::Migration[8.1]
  def change
    add_column :ballot_measures, :status, :string
    add_column :ballot_measures, :ballotpedia_url, :text
    add_column :ballot_measures, :scope_key, :string
    add_column :ballot_measures, :scope_value, :string
    add_column :ballotpedia_imports, :measures_created, :integer, null: false, default: 0
    add_index :ballot_measures, [:election_id, :identifier], unique: true, name: "idx_ballot_measures_election_identifier"
  end
end
