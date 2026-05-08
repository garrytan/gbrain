# Backfills UDC's logo_url and refreshes website_url to the endorsements page
# so the /elections partner row has a logo + working link. UDC already exists
# as Organization slug=united-democratic-club but was seeded before logos
# were captured.
#
# Re-runs the idempotent endorser seed importer, which picks up the updated
# entry from db/seeds/elections/endorsers.json.
class SeedUdcOrganizationLogo < ActiveRecord::Migration[8.0]
  def up
    payload_path = Rails.root.join("db/seeds/elections/endorsers.json")
    return unless payload_path.exist?

    payload = JSON.parse(payload_path.read)
    ElectionPayloadImporter.new(payload).import!
  end

  def down
    # No-op — logo is the preferred state going forward.
  end
end
