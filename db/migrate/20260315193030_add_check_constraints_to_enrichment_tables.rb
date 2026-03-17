class AddCheckConstraintsToEnrichmentTables < ActiveRecord::Migration[8.1]
  def change
    # Enum constraints
    add_check_constraint :enrichment_runs, "status IN ('pending', 'generating', 'ready_for_review', 'failed')",
      name: "enrichment_runs_status_check"

    add_check_constraint :candidacies, "bio_status IS NULL OR bio_status IN ('pending', 'generating', 'generated', 'failed', 'approved')",
      name: "candidacies_bio_status_check"

    # Non-negative counter constraints — enrichment_runs
    add_check_constraint :enrichment_runs, "total_count >= 0", name: "enrichment_runs_total_count_non_negative"
    add_check_constraint :enrichment_runs, "generated_count >= 0", name: "enrichment_runs_generated_count_non_negative"
    add_check_constraint :enrichment_runs, "skipped_count >= 0", name: "enrichment_runs_skipped_count_non_negative"
    add_check_constraint :enrichment_runs, "approved_count >= 0", name: "enrichment_runs_approved_count_non_negative"
    add_check_constraint :enrichment_runs, "sent_count >= 0", name: "enrichment_runs_sent_count_non_negative"

    # Non-negative counter constraints — elections
    add_check_constraint :elections, "candidates_enrichment_total >= 0", name: "elections_enrichment_total_non_negative"
    add_check_constraint :elections, "candidates_enriched >= 0", name: "elections_enriched_non_negative"
  end
end
