# db/seeds/elections_2020.rb
# November 2020 General Election data
# Source: SF Department of Elections certified results (sfelections.org/results/20201103/)

puts "Seeding November 2020 General Election..."

# Create the election
nov_2020 = ElectionImportService.import_election(
  jurisdiction_code: "ca_sf",
  year: 2020, month: 11, day: 3,
  name: "November 2020 General Election",
  type: "general"
)

# === PRESIDENT ===
# SF-only results from sfelections.org
president_race = ElectionImportService.import_race(
  election: nov_2020,
  office_title: "President",
  jurisdiction_code: "us"
)

ElectionImportService.import_candidacy(race: president_race, name: "Joe Biden", party: "Democrat", votes: 378156, pct: 85.26)
ElectionImportService.import_candidacy(race: president_race, name: "Donald Trump", party: "Republican", incumbent: true, votes: 56417, pct: 12.72)
ElectionImportService.set_winner(race: president_race, winner_name: "Joe Biden")

# === BOARD OF SUPERVISORS ===
# Odd-numbered districts in 2020 - Certified results from sfelections.org

# D1 - RCV Final Round (won by ~125 votes)
# First choice: Chan 13,422 (37.79%), Philhour 12,197 (34.34%)
d1_race = ElectionImportService.import_race(
  election: nov_2020,
  office_title: "Board of Supervisors",
  district_number: 1,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d1_race, name: "Connie Chan", party: "Democrat", votes: 13422, pct: 37.79)
ElectionImportService.import_candidacy(race: d1_race, name: "Marjan Philhour", party: "Democrat", votes: 12197, pct: 34.34)
ElectionImportService.set_winner(race: d1_race, winner_name: "Connie Chan")

# D3 - First choice results (Peskin won majority in round 1)
d3_race = ElectionImportService.import_race(
  election: nov_2020,
  office_title: "Board of Supervisors",
  district_number: 3,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d3_race, name: "Aaron Peskin", party: "Democrat", incumbent: true, votes: 15293, pct: 53.49)
ElectionImportService.import_candidacy(race: d3_race, name: "Danny Sauter", party: "Democrat", votes: 10451, pct: 36.56)
ElectionImportService.set_winner(race: d3_race, winner_name: "Aaron Peskin")

# D5 - First choice results (Preston won majority in round 1)
d5_race = ElectionImportService.import_race(
  election: nov_2020,
  office_title: "Board of Supervisors",
  district_number: 5,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d5_race, name: "Dean Preston", party: "Democrat", incumbent: true, votes: 21431, pct: 51.52)
ElectionImportService.import_candidacy(race: d5_race, name: "Vallie Brown", party: "Democrat", votes: 16730, pct: 40.22)
ElectionImportService.set_winner(race: d5_race, winner_name: "Dean Preston")

# D7 - RCV Final Round 6
# First choice: Engardio 9,216 (23.63%), Nguyen 8,195 (21.01%), Melgar 7,881 (third)
# Final: Melgar pulled ahead through RCV transfers
d7_race = ElectionImportService.import_race(
  election: nov_2020,
  office_title: "Board of Supervisors",
  district_number: 7,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d7_race, name: "Myrna Melgar", party: "Democrat", votes: 18561, pct: 53.1)
ElectionImportService.import_candidacy(race: d7_race, name: "Joel Engardio", party: "Democrat", votes: 16370, pct: 46.9)
ElectionImportService.import_candidacy(race: d7_race, name: "Vilaska Nguyen", party: "Democrat", votes: 8195, pct: 21.01)
ElectionImportService.set_winner(race: d7_race, winner_name: "Myrna Melgar")

# D9 - Unopposed
d9_race = ElectionImportService.import_race(
  election: nov_2020,
  office_title: "Board of Supervisors",
  district_number: 9,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d9_race, name: "Hillary Ronen", party: "Democrat", incumbent: true, votes: 27481, pct: 99.77)
ElectionImportService.set_winner(race: d9_race, winner_name: "Hillary Ronen")

# D11 - RCV Final Round 3
# Safaí won with ~54% vs Avalos ~46%
d11_race = ElectionImportService.import_race(
  election: nov_2020,
  office_title: "Board of Supervisors",
  district_number: 11,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d11_race, name: "Ahsha Safaí", party: "Democrat", incumbent: true, votes: 15033, pct: 48.34)
ElectionImportService.import_candidacy(race: d11_race, name: "John Avalos", party: "Democrat", votes: 13335, pct: 42.88)
ElectionImportService.set_winner(race: d11_race, winner_name: "Ahsha Safaí")

# === STATE PROPOSITIONS (Select key ones - SF results) ===
ElectionImportService.import_ballot_measure(
  election: nov_2020,
  identifier: "Prop 15",
  title: "Property Tax Assessment for Commercial and Industrial Properties",
  summary: "Changes property tax rules for commercial and industrial properties. Would allow reassessment of large commercial properties at market value.",
  result: "failed",
  yes_pct: 48.0,
  no_pct: 52.0,
  measure_type: "initiative"
)

ElectionImportService.import_ballot_measure(
  election: nov_2020,
  identifier: "Prop 16",
  title: "Repeal Proposition 209 Affirmative Action Prohibition",
  summary: "Allows government to consider race, sex, color, ethnicity, or national origin in public employment, education, and contracting.",
  result: "failed",
  yes_pct: 42.8,
  no_pct: 57.2,
  measure_type: "constitutional_amendment"
)

ElectionImportService.import_ballot_measure(
  election: nov_2020,
  identifier: "Prop 22",
  title: "App-Based Drivers as Contractors and Labor Policies",
  summary: "Considers app-based drivers to be independent contractors, not employees.",
  result: "passed",
  yes_pct: 58.6,
  no_pct: 41.4,
  measure_type: "initiative"
)

# === SF LOCAL MEASURES ===
# Certified results from sfelections.org
ElectionImportService.import_ballot_measure(
  election: nov_2020,
  identifier: "Prop A",
  title: "Health and Recovery General Obligation Bond",
  summary: "$487.5 million bond for earthquake safety, health facilities, homeless services, and parks.",
  result: "passed",
  yes_votes: 294117,
  no_votes: 122314,
  yes_pct: 70.63,
  no_pct: 29.37,
  measure_type: "bond",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2020,
  identifier: "Prop I",
  title: "Real Estate Transfer Tax",
  summary: "Increases transfer tax on properties over $10 million from 2.75% to 5.5%.",
  result: "passed",
  yes_votes: 235884,
  no_votes: 173984,
  yes_pct: 57.55,
  no_pct: 42.45,
  measure_type: "tax",
  placed_by: "supervisors"
)

puts "November 2020 election data seeded!"
puts "  Races: #{nov_2020.races.count}"
puts "  Candidates: #{Candidacy.joins(:race).where(races: { election: nov_2020 }).count}"
puts "  Ballot measures: #{nov_2020.ballot_measures.count}"
