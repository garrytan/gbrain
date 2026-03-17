class AddEnrichmentCountersToElections < ActiveRecord::Migration[7.2]
  def change
    add_column :elections, :candidates_enrichment_total, :integer, default: 0
    add_column :elections, :candidates_enriched, :integer, default: 0
  end
end
