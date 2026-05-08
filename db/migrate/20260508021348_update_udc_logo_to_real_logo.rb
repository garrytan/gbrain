# Replaces UDC's logo_url with the actual UDC logo (bear + Golden Gate Bridge
# crest from uniteddems.org's Wix CDN). The previous Google favicon proxy
# resolved to the generic Wix planet icon because UDC's site only sets the
# default Wix favicon.
#
# Re-runs the idempotent endorser seed importer to pick up the new URL from
# db/seeds/elections/endorsers.json.
class UpdateUdcLogoToRealLogo < ActiveRecord::Migration[8.0]
  def up
    payload_path = Rails.root.join("db/seeds/elections/endorsers.json")
    return unless payload_path.exist?

    payload = JSON.parse(payload_path.read)
    ElectionPayloadImporter.new(payload).import!
  end

  def down
    # No-op — the real logo is the preferred state going forward.
  end
end
