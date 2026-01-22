# db/seeds/elections_2022.rb
# November 2022 General Election data
# Source: SF Department of Elections certified results (sfelections.org/results/20221108/)

puts "Seeding November 2022 General Election..."

# Create the election
nov_2022 = ElectionImportService.import_election(
  jurisdiction_code: "ca_sf",
  year: 2022, month: 11, day: 8,
  name: "November 2022 General Election",
  type: "general"
)

# === GOVERNOR ===
gov_race = ElectionImportService.import_race(
  election: nov_2022,
  office_title: "Governor",
  jurisdiction_code: "ca"
)
ElectionImportService.import_candidacy(race: gov_race, name: "Gavin Newsom", party: "Democrat", incumbent: true, votes: 7714575, pct: 59.18)
ElectionImportService.import_candidacy(race: gov_race, name: "Brian Dahle", party: "Republican", votes: 5319515, pct: 40.82)
ElectionImportService.set_winner(race: gov_race, winner_name: "Gavin Newsom")

# === U.S. SENATE ===
senate_race = ElectionImportService.import_race(
  election: nov_2022,
  office_title: "U.S. Senate",
  jurisdiction_code: "us"
)
ElectionImportService.import_candidacy(race: senate_race, name: "Alex Padilla", party: "Democrat", incumbent: true, votes: 7698685, pct: 61.23)
ElectionImportService.import_candidacy(race: senate_race, name: "Mark Meuser", party: "Republican", votes: 4876108, pct: 38.77)
ElectionImportService.set_winner(race: senate_race, winner_name: "Alex Padilla")

# === SF BOARD OF SUPERVISORS ===
# Even-numbered districts in 2022 - Certified results from sfelections.org

# D2 - Unopposed
d2_race = ElectionImportService.import_race(
  election: nov_2022,
  office_title: "Board of Supervisors",
  district_number: 2,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d2_race, name: "Catherine Stefani", party: "Democrat", incumbent: true, votes: 22111, pct: 100.0)
ElectionImportService.set_winner(race: d2_race, winner_name: "Catherine Stefani")

# D4 - First choice RCV results
d4_race = ElectionImportService.import_race(
  election: nov_2022,
  office_title: "Board of Supervisors",
  district_number: 4,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d4_race, name: "Joel Engardio", party: "Democrat", votes: 13634, pct: 50.84)
ElectionImportService.import_candidacy(race: d4_race, name: "Gordon Mar", party: "Democrat", incumbent: true, votes: 13181, pct: 49.16)
ElectionImportService.set_winner(race: d4_race, winner_name: "Joel Engardio")

# D6 - First choice RCV results
d6_race = ElectionImportService.import_race(
  election: nov_2022,
  office_title: "Board of Supervisors",
  district_number: 6,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d6_race, name: "Matt Dorsey", party: "Democrat", incumbent: true, votes: 8234, pct: 50.83)
ElectionImportService.import_candidacy(race: d6_race, name: "Honey Mahogany", party: "Democrat", votes: 7084, pct: 43.73)
ElectionImportService.import_candidacy(race: d6_race, name: "Cherelle Jackson", party: "Democrat", votes: 528, pct: 3.26)
ElectionImportService.import_candidacy(race: d6_race, name: "Billie Cooper", party: "Democrat", votes: 352, pct: 2.17)
ElectionImportService.set_winner(race: d6_race, winner_name: "Matt Dorsey")

# D8
d8_race = ElectionImportService.import_race(
  election: nov_2022,
  office_title: "Board of Supervisors",
  district_number: 8,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d8_race, name: "Rafael Mandelman", party: "Democrat", incumbent: true, votes: 27277, pct: 77.54)
ElectionImportService.import_candidacy(race: d8_race, name: "Kate Stoia", party: "Democrat", votes: 7899, pct: 22.46)
ElectionImportService.set_winner(race: d8_race, winner_name: "Rafael Mandelman")

# D10 - Note: Brian Sam-Bodden
d10_race = ElectionImportService.import_race(
  election: nov_2022,
  office_title: "Board of Supervisors",
  district_number: 10,
  district_type: "supervisor"
)
ElectionImportService.import_candidacy(race: d10_race, name: "Shamann Walton", party: "Democrat", incumbent: true, votes: 12035, pct: 72.86)
ElectionImportService.import_candidacy(race: d10_race, name: "Brian Sam-Bodden", party: "Democrat", votes: 4483, pct: 27.14)
ElectionImportService.set_winner(race: d10_race, winner_name: "Shamann Walton")

# === STATE PROPOSITIONS ===
# Vote totals are SF-only results from sfelections.org
ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop 1",
  title: "Constitutional Right to Reproductive Freedom",
  summary: "Amends California Constitution to expressly include right to reproductive freedom.",
  result: "passed",
  yes_votes: 270446,
  no_votes: 31647,
  yes_pct: 89.52,
  no_pct: 10.48,
  measure_type: "constitutional_amendment",
  placed_by: "legislature"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop 26",
  title: "Legalize Sports Betting at Tribal Casinos",
  summary: "Allows in-person sports betting at tribal casinos and horse racetracks.",
  result: "failed",
  yes_votes: 111362,
  no_votes: 181076,
  yes_pct: 38.08,
  no_pct: 61.92,
  measure_type: "initiative"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop 27",
  title: "Legalize Online Sports Betting",
  summary: "Allows online and mobile sports betting by licensed tribes and companies.",
  result: "failed",
  yes_votes: 53690,
  no_votes: 242766,
  yes_pct: 18.11,
  no_pct: 81.89,
  measure_type: "initiative"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop 30",
  title: "Tax on Income Above $2M for Zero-Emission Vehicles",
  summary: "1.75% tax on incomes over $2M for EV purchases, charging stations, and wildfire prevention.",
  result: "failed",
  yes_votes: 196050,
  no_votes: 103138,
  yes_pct: 65.53,
  no_pct: 34.47,
  measure_type: "tax"
)

# === SF LOCAL MEASURES ===
# Certified results from sfelections.org
ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop A",
  title: "Retiree Health Benefits",
  summary: "Extends retiree health benefits to certain firefighters hired after 2012.",
  result: "passed",
  yes_votes: 187896,
  no_votes: 100841,
  yes_pct: 65.08,
  no_pct: 34.92,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop B",
  title: "Public Works Restructuring",
  summary: "Reorganizes the Department of Public Works.",
  result: "passed",
  yes_votes: 212016,
  no_votes: 72332,
  yes_pct: 74.56,
  no_pct: 25.44,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop C",
  title: "Homelessness Oversight Commission",
  summary: "Creates oversight commission for homelessness services.",
  result: "passed",
  yes_votes: 196111,
  no_votes: 94963,
  yes_pct: 67.37,
  no_pct: 32.63,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop D",
  title: "Affordable Housing Production (Initiative)",
  summary: "Streamlines approval for 100% affordable housing developments (citizen initiative version).",
  result: "failed",
  yes_votes: 141472,
  no_votes: 146128,
  yes_pct: 49.19,
  no_pct: 50.81,
  measure_type: "initiative"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop E",
  title: "Affordable Housing Production (Board)",
  summary: "Competing measure to Prop D with different streamlining approach (Board of Supervisors version).",
  result: "failed",
  yes_votes: 131543,
  no_votes: 153982,
  yes_pct: 46.07,
  no_pct: 53.93,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop F",
  title: "Library Preservation Fund",
  summary: "Continues and modifies funding for public libraries.",
  result: "passed",
  yes_votes: 239088,
  no_votes: 50440,
  yes_pct: 82.58,
  no_pct: 17.42,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop G",
  title: "School Funding",
  summary: "Extends additional funding for San Francisco Unified School District.",
  result: "passed",
  yes_votes: 226670,
  no_votes: 64750,
  yes_pct: 77.78,
  no_pct: 22.22,
  measure_type: "ordinance",
  placed_by: "supervisors"
)

ElectionImportService.import_ballot_measure(
  election: nov_2022,
  identifier: "Prop H",
  title: "Election Date Change",
  summary: "Moves city elections from odd to even years to increase turnout.",
  result: "passed",
  yes_votes: 203817,
  no_votes: 82365,
  yes_pct: 71.22,
  no_pct: 28.78,
  measure_type: "charter_amendment",
  placed_by: "supervisors"
)

puts "November 2022 election data seeded!"
puts "  Races: #{nov_2022.races.count}"
puts "  Candidates: #{Candidacy.joins(:race).where(races: { election: nov_2022 }).count}"
puts "  Ballot measures: #{nov_2022.ballot_measures.count}"
