class AddRemainingCheckConstraintsAndBioStatusIndex < ActiveRecord::Migration[8.0]
  def change
    # discovery_sources enum constraints
    add_check_constraint :discovery_sources,
      "source_type IN ('ballotpedia', 'vote_smart', 'sf_soda', 'ca_sos')",
      name: "chk_discovery_sources_source_type"
    add_check_constraint :discovery_sources,
      "status IN ('active', 'inactive', 'error')",
      name: "chk_discovery_sources_status"

    # race_change_alerts enum constraints
    add_check_constraint :race_change_alerts,
      "change_type IN ('withdrawal', 'new_entry')",
      name: "chk_race_change_alerts_change_type"
    add_check_constraint :race_change_alerts,
      "status IN ('pending', 'approved', 'dismissed')",
      name: "chk_race_change_alerts_status"
    add_check_constraint :race_change_alerts,
      "confidence IS NULL OR confidence IN ('high', 'medium', 'low')",
      name: "chk_race_change_alerts_confidence"

    # Missing index on candidacies.bio_status
    add_index :candidacies, :bio_status
  end
end
