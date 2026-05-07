# Re-runs the endorser seed importer to add CalMatters (and refresh the
# rest of the partner orgs from db/seeds/elections/endorsers.json).
#
# CalMatters does not endorse, but the /elections page renders it as one
# of the "Why Garry's List supports..." partners with logo + link, so it
# needs to exist as an Organization. Per CLAUDE.md: code that references
# a record by key must have a migration that creates that record.
class SeedCalmattersOrganization < ActiveRecord::Migration[8.0]
  def up
    payload_path = Rails.root.join("db/seeds/elections/endorsers.json")
    return unless payload_path.exist?

    payload = JSON.parse(payload_path.read)
    ElectionPayloadImporter.new(payload).import!
  end

  def down
    # Don't auto-delete on rollback — the org may be referenced elsewhere.
  end
end
