# SF Realtors' /government-affairs/ page is blank in production. Point the
# /elections partner-row link at their homepage instead. Re-runs the seed
# importer, which is idempotent and picks up the updated URL from
# db/seeds/elections/endorsers.json.
class UpdateSfRealtorsWebsiteUrl < ActiveRecord::Migration[8.0]
  def up
    payload_path = Rails.root.join("db/seeds/elections/endorsers.json")
    return unless payload_path.exist?

    payload = JSON.parse(payload_path.read)
    ElectionPayloadImporter.new(payload).import!
  end

  def down
    # No-op — homepage is the preferred URL going forward.
  end
end
