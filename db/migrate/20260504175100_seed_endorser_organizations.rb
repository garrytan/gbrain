# Seeds the initial set of voter-guide partner organizations into the
# `organizations` table by replaying db/seeds/elections/endorsers.json
# through the manual-injection importer.
#
# This is idempotent — the importer upserts by slug — so it's safe to
# re-run during development. Future updates to logos / colors / URLs
# happen out-of-band via:
#   bin/rails "elections:import[db/seeds/elections/endorsers.json]"
#
# Per CLAUDE.md: "If code references a record by key (FeatureFlag,
# Setting, config row), a migration MUST create that record." The
# voter-guide UI references these orgs by slug from candidacy
# endorsements, so they need to exist on first deploy.
class SeedEndorserOrganizations < ActiveRecord::Migration[8.0]
  def up
    payload_path = Rails.root.join("db/seeds/elections/endorsers.json")
    return unless payload_path.exist?

    payload = JSON.parse(payload_path.read)
    ElectionPayloadImporter.new(payload).import!
  end

  def down
    # We don't auto-delete orgs on rollback — they may be referenced by
    # candidacy.endorsements jsonb in production. Manual cleanup if needed.
  end
end
