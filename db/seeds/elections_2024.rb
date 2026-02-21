# db/seeds/elections_2024.rb
# November 2024 General Election data
# Source: SF Department of Elections certified results (sfelections.org/results/20241105/)

puts "Seeding November 2024 General Election..."

# Create the election
nov_2024 = ElectionImportService.import_election(
  jurisdiction_code: "ca_sf",
  year: 2024, month: 11, day: 5,
  name: "November 2024 General Election",
  type: "general"
)

# === PRESIDENT ===
president_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "President",
  jurisdiction_code: "us"
)
ElectionImportService.import_candidacy(race: president_race, name: "Donald Trump", party: "Republican", votes: 312795, pct: 50.3)
ElectionImportService.import_candidacy(race: president_race, name: "Kamala Harris", party: "Democrat", votes: 295841, pct: 47.6)
ElectionImportService.set_winner(race: president_race, winner_name: "Donald Trump")

# === SF MAYOR ===
# RCV Final Round 14 - Certified results
mayor_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "Mayor",
  jurisdiction_code: "ca_sf"
)

ElectionImportService.import_candidacy(
  race: mayor_race,
  name: "Daniel Lurie",
  party: "Democrat",
  votes: 182364,
  pct: 55.02,
  positions: { "housing" => "pro-building", "public_safety" => "strong", "homelessness" => "pragmatic" }
)

ElectionImportService.import_candidacy(
  race: mayor_race,
  name: "London Breed",
  party: "Democrat",
  incumbent: true,
  votes: 149113,
  pct: 44.98,
  positions: { "housing" => "moderate", "public_safety" => "moderate", "homelessness" => "status-quo" }
)

ElectionImportService.import_candidacy(race: mayor_race, name: "Mark Farrell", party: "Democrat")
ElectionImportService.import_candidacy(race: mayor_race, name: "Aaron Peskin", party: "Democrat")
ElectionImportService.import_candidacy(race: mayor_race, name: "Ahsha Safaí", party: "Democrat")

ElectionImportService.set_winner(race: mayor_race, winner_name: "Daniel Lurie")

# === SF DISTRICT ATTORNEY ===
# Two candidates only - Round 1 is final
da_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "District Attorney",
  jurisdiction_code: "ca_sf"
)

ElectionImportService.import_candidacy(
  race: da_race,
  name: "Brooke Jenkins",
  party: "Democrat",
  incumbent: true,
  votes: 228999,
  pct: 65.92
)

ElectionImportService.import_candidacy(race: da_race, name: "Ryan Khojasteh", party: "Democrat", votes: 118375, pct: 34.08)
ElectionImportService.set_winner(race: da_race, winner_name: "Brooke Jenkins")

# === SF BOARD OF SUPERVISORS ===
# Odd-numbered districts in 2024 - All RCV certified final round results

# D1 - RCV Final Round 4
d1_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "Board of Supervisors",
  district_number: 1,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(
  race: d1_race,
  name: "Connie Chan",
  party: "Democrat",
  incumbent: true,
  votes: 17800,
  pct: 51.90
)
ElectionImportService.import_candidacy(
  race: d1_race,
  name: "Marjan Philhour",
  party: "Democrat",
  votes: 16499,
  pct: 48.10
)
ElectionImportService.set_winner(race: d1_race, winner_name: "Connie Chan")

# D3 - RCV Final Round 5
d3_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "Board of Supervisors",
  district_number: 3,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d3_race, name: "Aaron Peskin", party: "Democrat", incumbent: true, withdrew: true)
ElectionImportService.import_candidacy(
  race: d3_race,
  name: "Danny Sauter",
  party: "Democrat",
  votes: 14056,
  pct: 54.97
)
ElectionImportService.import_candidacy(race: d3_race, name: "Sharon Lai", party: "Democrat", votes: 11512, pct: 45.03)
ElectionImportService.set_winner(race: d3_race, winner_name: "Danny Sauter")

# D5 - RCV Final Round 4
d5_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "Board of Supervisors",
  district_number: 5,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(
  race: d5_race,
  name: "Dean Preston",
  party: "Democrat",
  incumbent: true,
  votes: 13077,
  pct: 47.01
)
ElectionImportService.import_candidacy(
  race: d5_race,
  name: "Bilal Mahmood",
  party: "Democrat",
  votes: 14741,
  pct: 52.99
)
ElectionImportService.set_winner(race: d5_race, winner_name: "Bilal Mahmood")

# D7 - RCV Final Round
d7_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "Board of Supervisors",
  district_number: 7,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(
  race: d7_race,
  name: "Myrna Melgar",
  party: "Democrat",
  incumbent: true,
  votes: 18916,
  pct: 53.42
)
ElectionImportService.import_candidacy(
  race: d7_race,
  name: "Matt Boschetto",
  party: "Democrat",
  votes: 16496,
  pct: 46.58
)
ElectionImportService.set_winner(race: d7_race, winner_name: "Myrna Melgar")

# D9 - RCV Final Round 6
d9_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "Board of Supervisors",
  district_number: 9,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(
  race: d9_race,
  name: "Jackie Fielder",
  party: "Democrat",
  votes: 17546,
  pct: 59.66
)
ElectionImportService.import_candidacy(
  race: d9_race,
  name: "Trevor Chandler",
  party: "Democrat",
  votes: 11863,
  pct: 40.34
)
ElectionImportService.set_winner(race: d9_race, winner_name: "Jackie Fielder")

# D11 - RCV Final Round 6
d11_race = ElectionImportService.import_race(
  election: nov_2024,
  office_title: "Board of Supervisors",
  district_number: 11,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(
  race: d11_race,
  name: "Chyanne Chen",
  party: "Democrat",
  votes: 12001,
  pct: 50.42
)
ElectionImportService.import_candidacy(
  race: d11_race,
  name: "Michael Lai",
  party: "Democrat",
  votes: 11803,
  pct: 49.58
)
ElectionImportService.set_winner(race: d11_race, winner_name: "Chyanne Chen")

# === SF BALLOT MEASURES ===
# All certified results from sfelections.org

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop A",
  title: "Schools Improvement and Safety Bond",
  summary: "Authorizes the San Francisco Unified School District to issue $790 million in bonds for school facility improvements.",
  result: "passed",
  yes_votes: 282968,
  no_votes: 94329,
  yes_pct: 75.00,
  no_pct: 25.00,
  measure_type: "bond",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop B",
  title: "Community Health and Medical Facilities Bond",
  summary: "Authorizes $390 million in bonds for health and safety infrastructure.",
  result: "passed",
  yes_votes: 274187,
  no_votes: 102450,
  yes_pct: 72.80,
  no_pct: 27.20,
  measure_type: "bond",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop C",
  title: "Inspector General for Homelessness",
  summary: "Creates an independent Inspector General to oversee homelessness spending.",
  result: "passed",
  yes_votes: 225704,
  no_votes: 144662,
  yes_pct: 60.94,
  no_pct: 39.06,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop D",
  title: "City Commissions and Mayoral Authority",
  summary: "Modifies the structure and powers of city commissions and mayoral authority.",
  result: "failed",
  yes_votes: 158723,
  no_votes: 207604,
  yes_pct: 43.33,
  no_pct: 56.67,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop E",
  title: "Commission Task Force",
  summary: "Creates a task force to review city commissions.",
  result: "passed",
  yes_votes: 192540,
  no_votes: 171314,
  yes_pct: 52.92,
  no_pct: 47.08,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop F",
  title: "Police Staffing and Deferred Retirement",
  summary: "Changes police staffing requirements and retirement policies.",
  result: "failed",
  yes_votes: 163835,
  no_votes: 197836,
  yes_pct: 45.30,
  no_pct: 54.70,
  measure_type: "ordinance",
  placed_by: "initiative"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop G",
  title: "Rental Subsidies for Affordable Housing",
  summary: "Expands rental subsidy programs for affordable housing.",
  result: "passed",
  yes_votes: 217807,
  no_votes: 153017,
  yes_pct: 58.74,
  no_pct: 41.26,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop H",
  title: "Firefighter Retirement Benefits",
  summary: "Modifies retirement benefits for firefighters.",
  result: "passed",
  yes_votes: 192601,
  no_votes: 173341,
  yes_pct: 52.63,
  no_pct: 47.37,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop I",
  title: "Nurse and 911 Operator Benefits",
  summary: "Modifies retirement benefits for nurses and 911 operators.",
  result: "passed",
  yes_votes: 261318,
  no_votes: 102141,
  yes_pct: 71.90,
  no_pct: 28.10,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop J",
  title: "Children, Youth, and Families Programs",
  summary: "Continues funding for children, youth, and families programs.",
  result: "passed",
  yes_votes: 297972,
  no_votes: 64813,
  yes_pct: 82.13,
  no_pct: 17.87,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop K",
  title: "Closing Upper Great Highway",
  summary: "Permanently closes the upper Great Highway to cars, converting it to a park.",
  result: "passed",
  yes_votes: 206042,
  no_votes: 170447,
  yes_pct: 54.73,
  no_pct: 45.27,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop L",
  title: "Transportation Network Company Tax",
  summary: "Imposes a tax on transportation network companies (rideshare).",
  result: "passed",
  yes_votes: 210375,
  no_votes: 159200,
  yes_pct: 56.92,
  no_pct: 43.08,
  measure_type: "tax",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop M",
  title: "Business Tax Changes",
  summary: "Changes business taxes to a simplified payroll-based system.",
  result: "passed",
  yes_votes: 237930,
  no_votes: 104380,
  yes_pct: 69.51,
  no_pct: 30.49,
  measure_type: "tax",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop N",
  title: "First Responder Student Loan Fund",
  summary: "Creates a fund to help first responders with student loan repayment.",
  result: "passed",
  yes_votes: 187979,
  no_votes: 175453,
  yes_pct: 51.72,
  no_pct: 48.28,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "Prop O",
  title: "Reproductive Rights",
  summary: "Affirms San Francisco's support for reproductive rights.",
  result: "passed",
  yes_votes: 312914,
  no_votes: 60335,
  yes_pct: 83.84,
  no_pct: 16.16,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

# === STATE PROPOSITIONS ===
ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "State Prop 33",
  title: "Expand Local Rent Control",
  summary: "Repeals Costa-Hawkins, allowing cities to expand rent control to newer buildings.",
  result: "failed",
  yes_votes: 161551,
  no_votes: 217308,
  yes_pct: 42.64,
  no_pct: 57.36,
  measure_type: "initiative"
)

ElectionImportService.import_ballot_measure(
  election: nov_2024,
  identifier: "State Prop 36",
  title: "Drug and Theft Felony Charges",
  summary: "Increases penalties for certain theft and drug crimes, partially rolling back Prop 47.",
  result: "passed",
  yes_votes: 241916,
  no_votes: 136902,
  yes_pct: 63.86,
  no_pct: 36.14,
  measure_type: "initiative"
)

puts "November 2024 election data seeded!"
puts "  Races: #{nov_2024.races.count}"
puts "  Candidates: #{Candidacy.joins(:race).where(races: { election: nov_2024 }).count}"
puts "  Ballot measures: #{nov_2024.ballot_measures.count}"
