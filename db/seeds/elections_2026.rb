# db/seeds/elections_2026.rb
# November 2026 General Election data (upcoming)

puts "Seeding November 2026 General Election (upcoming)..."

# Create the election
nov_2026 = ElectionImportService.import_election(
  jurisdiction_code: "ca_sf",
  year: 2026, month: 11, day: 3,
  name: "November 2026 General Election",
  type: "general"
)

# Update with key dates
nov_2026.update!(
  registration_deadline: Date.new(2026, 10, 19),
  early_voting_start: Date.new(2026, 10, 5)
)

# === SF MAYOR ===
# Note: Daniel Lurie won in 2024, so 2026 would be first mayoral election after his term if he runs again
# or other candidates may emerge

mayor_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "Mayor",
  jurisdiction_code: "ca_sf",
  status: "filing_open"
)

# Potential candidates - status pending
ElectionImportService.import_candidacy(
  race: mayor_race,
  name: "Daniel Lurie",
  party: "Democrat",
  incumbent: true,
  gl_endorsement: :endorsed,
  gl_reasoning: "Daniel Lurie brings a fresh perspective and genuine commitment to solving SF's problems. His track record with Tipping Point shows he knows how to actually get things done.",
  positions: { "housing" => "pro-building", "public_safety" => "strong", "homelessness" => "pragmatic" }
)

# === SF BOARD OF SUPERVISORS ===
# Even-numbered districts in 2026

# D2 - Catherine Stefani term-limited
d2_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "Board of Supervisors",
  district_number: 2,
  district_type: "supervisor",
  status: "filing_open"
)

# D4 - Joel Engardio up for re-election
d4_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "Board of Supervisors",
  district_number: 4,
  district_type: "supervisor",
  status: "filing_open"
)
ElectionImportService.import_candidacy(
  race: d4_race,
  name: "Joel Engardio",
  party: "Democrat",
  incumbent: true,
  gl_endorsement: :endorsed,
  gl_reasoning: "Joel Engardio has been a solid moderate voice on the Board. He's been reliably pro-housing, sensible on public safety, and represents the values of the Sunset well.",
  positions: { "housing" => "pro-building", "public_safety" => "strong", "transit" => "pragmatic" }
)

# D6 - Matt Dorsey up for re-election
d6_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "Board of Supervisors",
  district_number: 6,
  district_type: "supervisor",
  status: "filing_open"
)
ElectionImportService.import_candidacy(
  race: d6_race,
  name: "Matt Dorsey",
  party: "Democrat",
  incumbent: true,
  gl_endorsement: :endorsed,
  gl_reasoning: "Matt Dorsey gets it on public safety. He's been one of the few supervisors willing to call out the enabling culture that let the Tenderloin and SoMa spiral. His personal experience with addiction gives him a perspective that's both compassionate AND realistic about what actually helps people recover.",
  positions: { "housing" => "pro-building", "public_safety" => "strong", "homelessness" => "pragmatic" }
)

# D8 - Rafael Mandelman term-limited
d8_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "Board of Supervisors",
  district_number: 8,
  district_type: "supervisor",
  status: "filing_open"
)

# D10 - Shamann Walton term-limited
d10_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "Board of Supervisors",
  district_number: 10,
  district_type: "supervisor",
  status: "filing_open"
)

# === GOVERNOR ===
# Gavin Newsom term-limited - wide open race
gov_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "Governor",
  jurisdiction_code: "ca",
  status: "filing_open"
)

# === U.S. SENATE ===
# Alex Padilla up for re-election
senate_race = ElectionImportService.import_race(
  election: nov_2026,
  office_title: "U.S. Senate",
  jurisdiction_code: "us",
  status: "filing_open"
)
ElectionImportService.import_candidacy(race: senate_race, name: "Alex Padilla", party: "Democrat", incumbent: true)

# === ANTICIPATED BALLOT MEASURES ===
# Note: These are hypothetical based on ongoing discussions

ElectionImportService.import_ballot_measure(
  election: nov_2026,
  identifier: "Prop A",
  title: "School Bond",
  summary: "Proposed bond for San Francisco Unified School District facility improvements.",
  gl_position: :no_position,
  gl_reasoning: "Details not yet finalized.",
  measure_type: "bond",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2026,
  identifier: "Prop B",
  title: "Community Health and Safety Bond",
  summary: "Authorizes $390 million in bonds for health and safety infrastructure.",
  gl_position: :no_position,
  gl_reasoning: "Details not yet finalized.",
  measure_type: "bond",
  placed_by: "supervisors"
)

puts "November 2026 election data seeded!"
puts "  Races: #{nov_2026.races.count}"
puts "  Candidates: #{Candidacy.joins(:race).where(races: { election: nov_2026 }).count}"
puts "  Ballot measures: #{nov_2026.ballot_measures.count}"
puts ""
puts "Note: 2026 election data is preliminary and will be updated as candidates file."
