class AddRunTypeAndResultsToEnrichmentRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :enrichment_runs, :run_type, :string, default: "enrichment"
    add_column :enrichment_runs, :results, :jsonb, default: {}
  end
end
