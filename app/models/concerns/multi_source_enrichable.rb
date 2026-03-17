# Shared "backfill blanks + merge data_sources" pattern for models that receive
# data from multiple election sources (Vote Smart, Ballotpedia, SF SODA, CA SOS).
#
# Models must have a `data_sources` JSONB column.
#
# Usage:
#   race.enrich_from("vote_smart", ballotpedia_url: "...", ocd_id: "...")
#   person.enrich_from("ballotpedia", bio: "...", vote_smart_id: 123)
module MultiSourceEnrichable
  extend ActiveSupport::Concern

  # Backfill blank fields from a named source, merge data_sources provenance.
  # Only writes attributes the model responds to; only fills blanks (never overwrites).
  # Saves if anything changed.
  def enrich_from(source_name, **attrs)
    source_meta = attrs.delete(:source_meta) || {}

    attrs.each do |field, value|
      next unless respond_to?("#{field}=")
      next unless value.present?
      current = send(field)
      next if current.present?
      send("#{field}=", value)
    end

    self.data_sources = (data_sources || {}).merge(
      source_name => { "enriched_at" => Time.current.iso8601 }.merge(source_meta.stringify_keys)
    )

    save! if changed?
    self
  end
end
