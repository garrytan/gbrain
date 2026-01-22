# db/seeds/elections_reference.rb
# Seeds jurisdictions, offices, and static reference data

puts "Seeding jurisdictions..."

# Jurisdictions hierarchy
us = Jurisdiction.find_or_create_by!(code: "us") do |j|
  j.name = "United States"
  j.jurisdiction_type = "federal"
end

ca = Jurisdiction.find_or_create_by!(code: "ca") do |j|
  j.name = "California"
  j.jurisdiction_type = "state"
  j.parent = us
  j.voting_methods = { "primary" => "top_two_jungle" }
end

sf = Jurisdiction.find_or_create_by!(code: "ca_sf") do |j|
  j.name = "San Francisco"
  j.jurisdiction_type = "municipal"
  j.parent = ca
  j.is_consolidated_city_county = true
  j.voting_methods = { "general" => "ranked_choice" }
end

puts "Created #{Jurisdiction.count} jurisdictions"

puts "Seeding offices..."

offices_data = [
  # San Francisco municipal offices
  { jurisdiction: sf, title: "Mayor", level: "municipal", term_years: 4, term_limit: 2, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "Board of Supervisors", level: "municipal", term_years: 4, term_limit: 2, is_districted: true, district_count: 11, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "District Attorney", level: "municipal", term_years: 4, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "City Attorney", level: "municipal", term_years: 4, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "Sheriff", level: "municipal", term_years: 4, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "Treasurer", level: "municipal", term_years: 4, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "Public Defender", level: "municipal", term_years: 4, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "Assessor-Recorder", level: "municipal", term_years: 4, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "Board of Education", level: "municipal", term_years: 4, is_districted: false, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "Community College Board", level: "municipal", term_years: 4, is_districted: false, voting_method: "ranked_choice", nonpartisan: true },
  { jurisdiction: sf, title: "BART Director", level: "regional", term_years: 4, is_districted: true, voting_method: "plurality", nonpartisan: true },

  # California state offices
  { jurisdiction: ca, title: "State Assembly", level: "state", term_years: 2, term_limit: 6, is_districted: true, voting_method: "plurality" },
  { jurisdiction: ca, title: "State Senate", level: "state", term_years: 4, term_limit: 6, is_districted: true, voting_method: "plurality" },
  { jurisdiction: ca, title: "Governor", level: "state", term_years: 4, term_limit: 2, voting_method: "plurality" },
  { jurisdiction: ca, title: "Lieutenant Governor", level: "state", term_years: 4, term_limit: 2, voting_method: "plurality" },
  { jurisdiction: ca, title: "Secretary of State", level: "state", term_years: 4, term_limit: 2, voting_method: "plurality" },
  { jurisdiction: ca, title: "Controller", level: "state", term_years: 4, term_limit: 2, voting_method: "plurality" },
  { jurisdiction: ca, title: "Treasurer", level: "state", term_years: 4, term_limit: 2, voting_method: "plurality" },
  { jurisdiction: ca, title: "Attorney General", level: "state", term_years: 4, term_limit: 2, voting_method: "plurality" },
  { jurisdiction: ca, title: "Insurance Commissioner", level: "state", term_years: 4, term_limit: 2, voting_method: "plurality" },
  { jurisdiction: ca, title: "Superintendent of Public Instruction", level: "state", term_years: 4, voting_method: "plurality", nonpartisan: true },

  # Federal offices
  { jurisdiction: us, title: "U.S. House of Representatives", level: "federal", term_years: 2, is_districted: true, voting_method: "plurality" },
  { jurisdiction: us, title: "U.S. Senate", level: "federal", term_years: 6, voting_method: "plurality" },
  { jurisdiction: us, title: "President", level: "federal", term_years: 4, term_limit: 2, voting_method: "electoral_college" },
]

offices_data.each do |data|
  Office.find_or_create_by!(jurisdiction: data[:jurisdiction], title: data[:title]) do |o|
    o.level = data[:level]
    o.term_years = data[:term_years]
    o.term_limit = data[:term_limit]
    o.is_districted = data[:is_districted] || false
    o.district_count = data[:district_count]
    o.voting_method = data[:voting_method]
    o.nonpartisan = data[:nonpartisan] || false
  end
end

puts "Created #{Office.count} offices"

puts "Elections reference data seeded successfully!"
