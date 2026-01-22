class EnhanceBallotMeasures < ActiveRecord::Migration[8.1]
  def change
    # Add jurisdiction reference
    add_reference :ballot_measures, :jurisdiction, foreign_key: true

    # Add new columns
    add_column :ballot_measures, :full_text_url, :text
    add_column :ballot_measures, :measure_type, :string  # constitutional_amendment, bond, tax, charter_amendment, etc.
    add_column :ballot_measures, :placed_by, :string     # legislature, initiative, referendum
    add_column :ballot_measures, :threshold, :string     # "50%", "55%", "66.67%"
    add_column :ballot_measures, :fiscal_impact, :text

    # Results
    add_column :ballot_measures, :yes_votes, :integer
    add_column :ballot_measures, :no_votes, :integer
    add_column :ballot_measures, :yes_pct, :decimal, precision: 5, scale: 2
    add_column :ballot_measures, :no_pct, :decimal, precision: 5, scale: 2
    add_column :ballot_measures, :result, :string  # passed, failed, pending

    # Metadata
    add_column :ballot_measures, :verified, :boolean, default: false
    add_column :ballot_measures, :supporters, :jsonb, default: []  # [{org: "...", amount: 50000}, ...]
    add_column :ballot_measures, :opponents, :jsonb, default: []
    add_column :ballot_measures, :sources, :jsonb, default: []
  end
end
