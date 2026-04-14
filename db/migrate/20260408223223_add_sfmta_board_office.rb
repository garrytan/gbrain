class AddSfmtaBoardOffice < ActiveRecord::Migration[8.1]
  def up
    sf = Jurisdiction.find_by(code: "ca_sf")
    return unless sf # Skip if jurisdiction not seeded

    Office.find_or_create_by!(slug: "sf-mta-board") do |o|
      o.title = "Municipal Transportation Agency (SFMTA) Board"
      o.jurisdiction = sf
      o.ocd_id = "ocd-division/country:us/state:ca/place:san_francisco"
      o.meeting_ingestion_sources = {
        "transcript" => {
          "type" => "granicus",
          "view_id" => 55,
          "base_url" => "https://sanfrancisco.granicus.com"
        },
        "documents" => {
          "type" => "exa",
          "meetings_url" => "https://www.sfmta.com/calendar"
        }
      }
    end
  end

  def down
    Office.find_by(slug: "sf-mta-board")&.destroy
  end
end
