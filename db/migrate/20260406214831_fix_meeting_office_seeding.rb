class FixMeetingOfficeSeeding < ActiveRecord::Migration[8.1]
  # The original migration (20260404222151) looked for SF jurisdiction by OCD code
  # ("ocd-division/country:us/state:ca/place:san_francisco") but the actual code
  # in the jurisdictions table is "ca_sf". This migration fixes that and ensures
  # all offices have complete Granicus config (including base_url, which was missing).

  SF_BODIES = [
    { title: "Board of Supervisors", slug: "sf-board-of-supervisors", view_id: 10 },
    { title: "Planning Commission", slug: "sf-planning-commission", view_id: 20 },
    { title: "Police Commission", slug: "sf-police-commission", view_id: 21 },
    { title: "Budget and Finance Committee", slug: "sf-budget-finance", view_id: 7 },
    { title: "Land Use and Transportation Committee", slug: "sf-land-use", view_id: 177 },
    { title: "Rules Committee", slug: "sf-rules-committee", view_id: 13 },
    { title: "Government Audit and Oversight Committee", slug: "sf-govt-audit", view_id: 11 },
  ].freeze

  def up
    sf = Jurisdiction.find_by(code: "ca_sf")
    unless sf
      say "SF jurisdiction (ca_sf) not found — skipping office seeding"
      return
    end

    SF_BODIES.each do |attrs|
      office = Office.find_or_create_by!(slug: attrs[:slug]) do |o|
        o.title = attrs[:title]
        o.level = "municipal"
        o.jurisdiction = sf
      end

      office.update!(meeting_ingestion_sources: office.meeting_ingestion_sources.deep_merge(
        "transcript" => {
          "type" => "granicus",
          "view_id" => attrs[:view_id],
          "base_url" => "https://sanfrancisco.granicus.com"
        }
      ))

      say "  #{office.title}: view_id=#{attrs[:view_id]}, base_url set"
    end
  end

  def down
    # Don't destroy offices on rollback — just clear the ingestion sources
    # that this migration set (the original migration may have partially set them)
    SF_BODIES.each do |attrs|
      Office.find_by(slug: attrs[:slug])&.update!(meeting_ingestion_sources: {})
    end
  end
end
