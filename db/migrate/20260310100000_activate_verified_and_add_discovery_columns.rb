class ActivateVerifiedAndAddDiscoveryColumns < ActiveRecord::Migration[8.0]
  def up
    # 1. Activate verified gate — existing races/measures stay visible
    Race.unscoped.update_all(verified: true)
    BallotMeasure.unscoped.update_all(verified: true)

    # 2. Add data_sources JSONB for provenance tracking
    add_column :races, :data_sources, :jsonb, default: {}
    add_column :ballot_measures, :data_sources, :jsonb, default: {}
    add_column :people, :data_sources, :jsonb, default: {}

    # 3. Add district_type + needs_classification to offices
    add_column :offices, :district_type, :string
    add_column :offices, :needs_classification, :boolean, default: false, null: false

    # 4. Backfill Office.district_type from existing infer_district_type logic
    Office.reset_column_information
    Office.find_each do |o|
      dt = case o.title
           when /Board of Supervisors|Supervisor/i then "supervisor"
           when /State Assembly/i then "assembly"
           when /State Senate/i then "senate"
           when /U\.S\. House|Congress/i then "congressional"
           when /BART/i then "bart"
           else "citywide"
      end
      o.update_column(:district_type, dt)
    end

    # 5. Partial indexes for pending review queries
    add_index :races, :verified, where: "verified = false", name: "index_races_pending_review"
    add_index :ballot_measures, :verified, where: "verified = false", name: "index_ballot_measures_pending_review"

    # 6. Create discovery_sources table
    create_table :discovery_sources do |t|
      t.string :url, null: false
      t.string :source_type, null: false
      t.string :state, default: "CA"
      t.datetime :last_checked_at
      t.string :status, default: "active"
      t.jsonb :metadata, default: {}
      t.timestamps
    end
    add_index :discovery_sources, [:source_type, :last_checked_at]
    add_index :discovery_sources, :url, unique: true
  end

  def down
    drop_table :discovery_sources

    remove_index :ballot_measures, name: "index_ballot_measures_pending_review"
    remove_index :races, name: "index_races_pending_review"

    remove_column :offices, :needs_classification
    remove_column :offices, :district_type

    remove_column :people, :data_sources
    remove_column :ballot_measures, :data_sources
    remove_column :races, :data_sources

    # Don't revert verified backfill — reverting to false would hide all data
  end
end
