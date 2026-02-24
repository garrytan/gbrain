class ElectionsUniqueByDate < ActiveRecord::Migration[8.1]
  def up
    # Delete all seed/imported election data — starting fresh.
    # Elections are now defined solely by date; jurisdiction and type
    # live on races, not the election itself.
    execute "DELETE FROM candidacies"
    execute "DELETE FROM ballot_measures"
    execute "DELETE FROM races"
    execute "DELETE FROM elections"
    execute "DELETE FROM ballotpedia_imports"

    # Drop old composite unique index
    remove_index :elections, name: "index_elections_on_jurisdiction_id_and_date_and_election_type"

    # Add date-only unique index
    add_index :elections, :date, unique: true

    # Drop columns that no longer belong on Election
    remove_column :elections, :jurisdiction_id, :bigint
    remove_column :elections, :election_type, :string
    remove_column :elections, :jurisdiction, :string
  end

  def down
    add_column :elections, :jurisdiction, :string
    add_column :elections, :election_type, :string
    add_column :elections, :jurisdiction_id, :bigint

    remove_index :elections, :date
    add_index :elections, [:jurisdiction_id, :date, :election_type],
              unique: true,
              where: "jurisdiction_id IS NOT NULL",
              name: "index_elections_on_jurisdiction_id_and_date_and_election_type"
  end
end
