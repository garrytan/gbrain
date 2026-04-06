class SeedVoterGuideOrgsAndJurisdictions < ActiveRecord::Migration[8.1]
  def up
    # ── Organizations with voter guide URLs ──────────────────────────
    orgs = [
      {
        name: "GrowSF",
        slug: "growsf",
        gl_affinity_score: 90,
        region: "sf",
        group_type: "advocacy",
        website_url: "https://growsf.org",
        voter_guide_urls: [
          "https://growsf.org/voter-guide/"
        ],
        mission_statement: "Making San Francisco a city that works for everyone.",
        core_issues: ["housing", "public_safety", "government_accountability"]
      },
      {
        name: "Blueprint SF",
        slug: "blueprint-sf",
        gl_affinity_score: 85,
        region: "sf",
        group_type: "advocacy",
        website_url: "https://sfblueprint.org",
        voter_guide_urls: [],
        mission_statement: "Building a better San Francisco through pragmatic civic engagement.",
        core_issues: ["housing", "public_safety", "education"]
      },
      {
        name: "Thrive LA",
        slug: "thrive-la",
        gl_affinity_score: 80,
        region: "la_county",
        group_type: "pac",
        website_url: "https://www.thrivelosangeles.org",
        voter_guide_urls: [
          "https://www.thrivelosangeles.org/pac_endorsements"
        ],
        mission_statement: "Electing pragmatic, community-driven leaders in Los Angeles.",
        core_issues: ["housing", "public_safety", "fiscal_responsibility"]
      },
      {
        name: "Vibrant LA",
        slug: "vibrant-la",
        gl_affinity_score: 75,
        region: "la_county",
        group_type: "advocacy",
        website_url: "https://vibrantla.org",
        voter_guide_urls: [],
        mission_statement: "Transforming Los Angeles into a safe, clean, and prosperous city for all.",
        core_issues: ["public_safety", "government_accountability"]
      }
    ]

    orgs.each do |attrs|
      org = Organization.find_or_create_by!(slug: attrs[:slug]) do |o|
        o.assign_attributes(attrs)
      end
      # Update voter_guide_urls on pre-existing records (find_or_create_by! block only runs on create)
      org.update!(voter_guide_urls: attrs[:voter_guide_urls]) if org.voter_guide_urls.nil? && attrs[:voter_guide_urls].present?
    end

    # ── Bay Area municipal jurisdictions ──────────────────────────────
    ca = Jurisdiction.find_by(code: "ca")
    return unless ca # Skip if CA jurisdiction doesn't exist yet

    bay_area_cities = {
      "ca_oakland" => "City of Oakland",
      "ca_sanjose" => "City of San Jose",
      "ca_berkeley" => "City of Berkeley",
      "ca_paloalto" => "City of Palo Alto",
      "ca_mountainview" => "City of Mountain View",
      "ca_sunnyvale" => "City of Sunnyvale",
      "ca_santaclara" => "City of Santa Clara",
      "ca_fremont" => "City of Fremont",
      "ca_hayward" => "City of Hayward",
      "ca_richmond" => "City of Richmond",
      "ca_redwoodcity" => "City of Redwood City",
      "ca_sanmateo" => "City of San Mateo",
      "ca_dalycity" => "City of Daly City"
    }

    la_county_cities = {
      "ca_la" => "City of Los Angeles",
      "ca_longbeach" => "City of Long Beach",
      "ca_pasadena" => "City of Pasadena",
      "ca_santamonica" => "City of Santa Monica",
      "ca_culvercity" => "City of Culver City",
      "ca_westhollywood" => "City of West Hollywood",
      "ca_glendale" => "City of Glendale",
      "ca_burbank" => "City of Burbank",
      "ca_inglewood" => "City of Inglewood",
      "ca_torrance" => "City of Torrance",
      "ca_pomona" => "City of Pomona"
    }

    [bay_area_cities, la_county_cities].each do |cities|
      cities.each do |code, name|
        Jurisdiction.find_or_create_by!(code: code) do |j|
          j.name = name
          j.jurisdiction_type = "municipal"
          j.parent = ca
        end
      end
    end
  end

  def down
    # Use delete (not destroy) to avoid callback cascades on rollback
    %w[growsf blueprint-sf thrive-la vibrant-la].each do |slug|
      Organization.find_by(slug: slug)&.delete
    end

    codes = %w[
      ca_oakland ca_sanjose ca_berkeley ca_paloalto ca_mountainview
      ca_sunnyvale ca_santaclara ca_fremont ca_hayward ca_richmond
      ca_redwoodcity ca_sanmateo ca_dalycity ca_la ca_longbeach
      ca_pasadena ca_santamonica ca_culvercity ca_westhollywood
      ca_glendale ca_burbank ca_inglewood ca_torrance ca_pomona
    ]
    Jurisdiction.where(code: codes).delete_all
  end
end
