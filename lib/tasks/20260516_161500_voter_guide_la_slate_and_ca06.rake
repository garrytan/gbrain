# Adds the Los Angeles city/county races that Thrive LA endorses (which we
# skipped in #1027 because they weren't yet in election 136), plus Thien
# Ho's CA-06 congressional race, to the June 2026 California Primary
# (election 136).
#
# Scope (decided with Garry): create each race + Thrive LA's endorsed
# candidate(s) fully formed (party, role_title, bio) and attach the Thrive
# LA org endorsement. Mayor also gets Nithya Raman (whom Thrive explicitly
# campaigns to "block" — recorded as an `opposed` position). We do NOT
# fabricate full opponent fields that Thrive's guide doesn't substantiate.
#
# Thien Ho (Sacramento County DA) runs in CA-06. None of our voter-guide
# partner orgs endorsed him (his backers are CAPA21, Sacramento Democratic
# Alliance, etc. — not GL partners), so his candidacy carries NO partner
# endorsement. Incumbent Ami Bera is added as the documented opponent.
#
# Source for all Thrive LA positions:
#   https://www.thrivelosangeles.org/voter-guide
#
# Race shape mirrors the existing CA House races / the #1019 CA-14 rake:
# Race has no Office (office_id nullable); jurisdiction is a string and is
# required; ocd_id is optional and only set where the division id is
# unambiguous (omitted, not guessed, otherwise).
#
# Idempotent. Transaction-wrapped; dry_run rolls back. Person rows are
# reused by parameterized slug (matches Person#generate_slug). Candidacy
# rows keyed by (race, person). Endorsement upsert is row-safe: it strips
# only Thrive LA's prior entry on that record and re-adds, preserving every
# other org's endorsements.
#
# Usage:
#   bin/rails t20260516_161500_voter_guide_la_slate_and_ca06:run
#   bin/rails "t20260516_161500_voter_guide_la_slate_and_ca06:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260516_161500_voter_guide_la_slate_and_ca06:run'

namespace :t20260516_161500_voter_guide_la_slate_and_ca06 do
  ELECTION_ID    = 136
  THRIVE_SLUG    = "thrive-la"
  THRIVE_SOURCE  = "https://www.thrivelosangeles.org/voter-guide"

  LA_CITY   = "City of Los Angeles"
  LA_COUNTY = "Los Angeles County"
  LAUSD     = "Los Angeles Unified School District"
  CALIF     = "California"

  OCD_LA_CITY   = "ocd-division/country:us/state:ca/place:los_angeles"
  OCD_LA_COUNTY = "ocd-division/country:us/state:ca/county:los_angeles"

  # Each race: slug => { name, jurisdiction, ocd_id (nil ok), candidates: [
  #   [name, party, role_title, bio, thrive_position] ] }
  # thrive_position: "endorsed" | "opposed" | nil (no Thrive position)
  RACES = {
    "mayor-of-los-angeles" => {
      name: "Mayor of Los Angeles", jurisdiction: LA_CITY, ocd_id: OCD_LA_CITY,
      candidates: [
        ["Karen Bass", "democrat", "Mayor of Los Angeles",
         "Incumbent Mayor of Los Angeles since December 2022, the first woman and second Black mayor in the city's history. She previously served as U.S. Representative for California's 37th District (2011–2022) and as Speaker of the California State Assembly, where she was the first Black woman to lead a state legislative chamber in U.S. history. Before elected office she founded the Community Coalition, a South Los Angeles social-justice nonprofit. She is seeking a second term on a record centered on homelessness, public safety, and Palisades wildfire recovery.", "endorsed"],
        ["Spencer Pratt", "republican", "Reality TV personality and wildfire-recovery advocate",
         "Reality-television personality known for MTV's \"The Hills\" who became a vocal advocate for Palisades wildfire victims after his own home was destroyed in the January 2025 fire. He sued the City of Los Angeles and the Department of Water and Power over the fire response and announced his mayoral campaign on January 7, 2026, the one-year anniversary of the blaze. Running as an outsider sharply critical of City Hall's emergency management, he polled second in a May 2026 Emerson College survey, ahead of Councilmember Nithya Raman. Thrive LA endorses him jointly with Mayor Bass to keep the strongest non-DSA options advancing through the primary.", "endorsed"],
        ["Nithya Raman", "democrat", "Los Angeles City Councilmember (District 4)",
         "Los Angeles City Councilmember for District 4 since 2020, re-elected in 2024, and an urban planner by training. She was twice elected with backing from the local chapter of the Democratic Socialists of America and entered the 2026 mayoral race in February. She is one of the leading challengers to Mayor Bass, drawing significant funding from the entertainment industry. Thrive LA explicitly campaigns to block her from advancing to the November general election.", "opposed"]
      ]
    },
    "los-angeles-city-attorney" => {
      name: "Los Angeles City Attorney", jurisdiction: LA_CITY, ocd_id: OCD_LA_CITY,
      candidates: [
        ["Hydee Feldstein Soto", "democrat", "Los Angeles City Attorney",
         "Incumbent Los Angeles City Attorney, elected in 2022 as the first Latina to hold the office. A longtime attorney with a background in corporate, finance, and real-estate law, she was active in neighborhood-council and homeowner advocacy before running. She has led the campaign field in fundraising and is seeking a second term overseeing the city's largest municipal law office.", "endorsed"],
        ["John McKinney", "democrat", "Deputy District Attorney, Los Angeles County",
         "Career Los Angeles County Deputy District Attorney who has prosecuted serious violent-crime and public-corruption cases. He is running for City Attorney on a public-safety and government-accountability platform, positioning himself as the law-enforcement candidate in the race. He previously ran for City Council in the Harbor area before entering the citywide contest.", "endorsed"]
      ]
    },
    "los-angeles-city-controller" => {
      name: "Los Angeles City Controller", jurisdiction: LA_CITY, ocd_id: OCD_LA_CITY,
      candidates: [
        ["Zach Sokoloff", "democrat", "Real estate and infrastructure executive",
         "Real-estate and infrastructure executive with Hackman Capital Partners, the firm that owns Television City and other major Los Angeles studio properties. He is challenging incumbent Controller Kenneth Mejia on a platform of fiscal accountability, faster audits, and clearer public reporting of city spending. He has raised significant funds for a first municipal bid, including substantial independent-expenditure support.", "endorsed"]
      ]
    },
    "los-angeles-city-council-district-1" => {
      name: "Los Angeles City Council — District 1", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:1",
      candidates: [["Maria Lou Calanche", "no_party_preference", "Education nonprofit founder (Legacy LA)",
        "Founder and executive director of Legacy LA, a youth-development nonprofit serving Boyle Heights and the Eastside. A longtime community organizer with a background in education and public health, she previously ran for the District 14 council seat. She is running in District 1 on a platform of neighborhood investment, youth services, and responsive constituent services.", "endorsed"]]
    },
    "los-angeles-city-council-district-3" => {
      name: "Los Angeles City Council — District 3", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:3",
      candidates: [["Timothy K. Gaspar", "no_party_preference", "Insurance business owner",
        "Owner of an independent insurance agency in the west San Fernando Valley and a longtime small-business advocate. He is running in District 3 on a public-safety, homelessness-enforcement, and constituent-services platform, casting himself as a practical alternative focused on basic city services. This is his first run for elected office.", "endorsed"]]
    },
    "los-angeles-city-council-district-5" => {
      name: "Los Angeles City Council — District 5", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:5",
      candidates: [["Katy Yaroslavsky", "democrat", "Los Angeles City Councilmember (District 5)",
        "Incumbent Los Angeles City Councilmember for District 5 since 2022, representing a Westside district that includes the Pacific Palisades. Before her election she served as senior environmental and energy policy deputy to County Supervisor Sheila Kuehl. On the council she has focused on climate policy, housing production, and wildfire recovery and resilience. She is seeking a second term.", "endorsed"]]
    },
    "los-angeles-city-council-district-7" => {
      name: "Los Angeles City Council — District 7", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:7",
      candidates: [["Monica Rodriguez", "democrat", "Los Angeles City Councilmember (District 7)",
        "Incumbent Los Angeles City Councilmember for District 7 since 2017, representing the northeast San Fernando Valley. She is one of the council's most consistent public-safety voices, frequently pressing on policing, emergency response, and infrastructure and street-services delivery. She previously served on the city's Board of Public Works. She is seeking re-election.", "endorsed"]]
    },
    "los-angeles-city-council-district-9" => {
      name: "Los Angeles City Council — District 9", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:9",
      candidates: [["Jose Ugarte", "no_party_preference", "Labor and community organizer",
        "Labor and community organizer with a background in workforce and economic-development advocacy in South Los Angeles. He is running for the open District 9 council seat on jobs, housing, and neighborhood-safety priorities. He has built support among local labor and community organizations in the district.", "endorsed"]]
    },
    "los-angeles-city-council-district-11" => {
      name: "Los Angeles City Council — District 11", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:11",
      candidates: [["Traci Park", "democrat", "Los Angeles City Councilmember (District 11)",
        "Incumbent Los Angeles City Councilmember for District 11 since 2022, representing a coastal Westside district from Pacific Palisades to LAX. An employment and labor attorney by background, she won as a moderate focused on public safety and homelessness. Since the January 2025 Palisades fire she has been a central figure in rebuilding and recovery policy. She is seeking a second term.", "endorsed"]]
    },
    "los-angeles-city-council-district-13" => {
      name: "Los Angeles City Council — District 13", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:13",
      candidates: [
        ["Rich Sarian", "no_party_preference", "Small business owner and neighborhood advocate",
         "Small-business owner and neighborhood advocate challenging for the District 13 council seat covering parts of Hollywood, Silver Lake, and the eastern Valley. He is running on public safety, homelessness response, and small-business recovery. Thrive LA endorses him jointly with Dylan Kendall to keep multiple credible challengers viable in the open-primary field.", "endorsed"],
        ["Dylan Kendall", "no_party_preference", "Attorney and small business owner",
         "Attorney and small-business owner running for the District 13 council seat on neighborhood services, housing, and quality-of-life issues. A longtime community advocate in the district, this is her bid to unseat the incumbent in a crowded primary. Thrive LA endorses her jointly with Rich Sarian.", "endorsed"]
      ]
    },
    "los-angeles-city-council-district-15" => {
      name: "Los Angeles City Council — District 15", jurisdiction: LA_CITY,
      ocd_id: "#{OCD_LA_CITY}/council_district:15",
      candidates: [["Tim McOsker", "democrat", "Los Angeles City Councilmember (District 15)",
        "Incumbent Los Angeles City Councilmember for District 15 since 2022, representing the Harbor-area communities of San Pedro, Wilmington, and Watts. A longtime civic attorney, he served as chief of staff to former Mayor James Hahn and led a public-safety nonprofit before his election. On the council he focuses on port-adjacent economic development, infrastructure, and homelessness. He is seeking re-election.", "endorsed"]]
    },
    "los-angeles-county-assessor" => {
      name: "Los Angeles County Assessor", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Jeffrey Prang", "democrat", "Los Angeles County Assessor",
        "Incumbent Los Angeles County Assessor since 2014, overseeing the largest local property-assessment agency in the United States. He previously served four terms on the West Hollywood City Council, including as mayor. As Assessor he has emphasized ethics reform and modernization of the office following an earlier corruption scandal he inherited. He is seeking another term.", "endorsed"]]
    },
    "los-angeles-county-sheriff" => {
      name: "Los Angeles County Sheriff", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Robert Luna", "no_party_preference", "Sheriff of Los Angeles County",
        "Incumbent Sheriff of Los Angeles County since December 2022, leading the largest sheriff's department in the United States. He served more than 36 years with the Long Beach Police Department, rising to Chief of Police from 2014 to 2021. He was elected on a reform platform emphasizing accountability, deputy-gang eradication, and rebuilding trust with the Board of Supervisors and oversight bodies. He is running for a second term.", "endorsed"]]
    },
    "lausd-board-district-4" => {
      name: "Los Angeles Unified School District — Board District 4", jurisdiction: LAUSD, ocd_id: OCD_LA_COUNTY,
      candidates: [["Nick Melvoin", "no_party_preference", "LAUSD Board Member (District 4)",
        "Two-term Los Angeles Unified School District Board Member for District 4, first elected in 2017 and serving as board president from 2017 to 2020. A former middle-school teacher who entered the classroom through Teach For America, he later became an education-civil-rights attorney. On the board he has championed school-choice flexibility, fiscal transparency, and reading and outcomes accountability. He is seeking a third term.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-14" => {
      name: "Los Angeles County Superior Court Judge — Office 14", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Irene Lee", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 14)",
        "Irene Lee is a candidate for Judge of the Los Angeles County Superior Court, Office 14, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses her as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-64" => {
      name: "Los Angeles County Superior Court Judge — Office 64", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Maria Ghobadi", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 64)",
        "Maria Ghobadi is a candidate for Judge of the Los Angeles County Superior Court, Office 64, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses her as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-65" => {
      name: "Los Angeles County Superior Court Judge — Office 65", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Samuel Wolloch Krause", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 65)",
        "Samuel Wolloch Krause is a candidate for Judge of the Los Angeles County Superior Court, Office 65, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses him as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-66" => {
      name: "Los Angeles County Superior Court Judge — Office 66", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Ben Forer", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 66)",
        "Ben Forer is a candidate for Judge of the Los Angeles County Superior Court, Office 66, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses him as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-81" => {
      name: "Los Angeles County Superior Court Judge — Office 81", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["David Walgren", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 81)",
        "David Walgren is a veteran Los Angeles County prosecutor and candidate for Judge of the Superior Court, Office 81, a nonpartisan countywide judicial race on the June 2026 primary ballot. He is best known as the lead prosecutor in People v. Conrad Murray, the involuntary-manslaughter case arising from the death of Michael Jackson. Thrive LA endorses him as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-87" => {
      name: "Los Angeles County Superior Court Judge — Office 87", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["David DeJute", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 87)",
        "David DeJute is a candidate for Judge of the Los Angeles County Superior Court, Office 87, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses him as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-131" => {
      name: "Los Angeles County Superior Court Judge — Office 131", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Donna Tryfman", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 131)",
        "Donna Tryfman is a candidate for Judge of the Los Angeles County Superior Court, Office 131, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses her as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-176" => {
      name: "Los Angeles County Superior Court Judge — Office 176", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Gloria Marin", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 176)",
        "Gloria Marin is a candidate for Judge of the Los Angeles County Superior Court, Office 176, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses her as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "los-angeles-county-superior-court-judge-office-181" => {
      name: "Los Angeles County Superior Court Judge — Office 181", jurisdiction: LA_COUNTY, ocd_id: OCD_LA_COUNTY,
      candidates: [["Ryan Dibble", "no_party_preference", "Candidate for Judge, LA County Superior Court (Office 181)",
        "Ryan Dibble is a candidate for Judge of the Los Angeles County Superior Court, Office 181, a nonpartisan countywide judicial race on the June 2026 primary ballot. Thrive LA endorses him as part of its recommended slate of Superior Court judicial candidates.", "endorsed"]]
    },
    "us-house-california-6th-congressional-district" => {
      name: "U.S. House — California 6th Congressional District", jurisdiction: CALIF,
      ocd_id: "ocd-division/country:us/state:ca/cd:6",
      candidates: [
        ["Thien Ho", "democrat", "Sacramento County District Attorney",
         "Sacramento County District Attorney since January 2023, the first Vietnamese American elected to the office. His family fled Vietnam in 1976, spent time in a Malaysian refugee camp, and resettled in San Francisco; he earned a political-science degree from UC Davis in 1995 and a law degree from McGeorge School of Law. Over a 25-year prosecutorial career he tried sexual-assault, gang, and homicide cases and served as the lead prosecutor who won the conviction of the Golden State Killer, Joseph DeAngelo, later writing a 2025 memoir about the case. A Democrat, he is running in California's 6th Congressional District on a public-safety and rule-of-law platform.", nil],
        ["Ami Bera", "democrat", "U.S. Representative (CA-06)",
         "Incumbent U.S. Representative for California's 6th Congressional District, in Congress since 2013 and one of the longest-serving Indian American members of the House. A physician by training, he previously served as Sacramento County's chief medical officer and as an associate dean at the UC Davis School of Medicine. He sits on the House Foreign Affairs and Science, Space, and Technology committees and is known as a centrist Democrat. He faces a primary challenge from Sacramento County District Attorney Thien Ho.", nil]
      ]
    }
  }.freeze

  # identifier, slug, title, measure_type, jurisdiction-ocd, thrive yes/no
  MEASURES = [
    ["Prop CB", "los-angeles-proposition-cb-cannabis-business-tax", "Cannabis Business Tax Extension", "tax", OCD_LA_CITY, "yes"],
    ["Prop TC", "los-angeles-proposition-tc-hotel-tax-online-travel", "Hotel Tax — Online Travel Companies", "tax", OCD_LA_CITY, "no"],
    ["Prop TT", "los-angeles-proposition-tt-hotel-tax-short-term-rentals", "Hotel Tax — Short-Term Rentals", "tax", OCD_LA_CITY, "no"],
    ["Measure ER", "los-angeles-county-measure-er-sales-tax-health-services", "Los Angeles County Sales Tax for Health Services", "tax", OCD_LA_COUNTY, "no"]
  ].freeze

  desc "Add Thrive LA's LA city/county slate + Thien Ho CA-06 to election 136 (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    election = Election.find_by(id: ELECTION_ID)
    abort "election #{ELECTION_ID} not found" if election.nil?
    thrive = Organization.find_by(slug: THRIVE_SLUG)
    abort "organization #{THRIVE_SLUG} not found (run #1027 rake first)" if thrive.nil?

    puts "LA slate + CA-06#{' (DRY RUN)' if dry_run}"
    puts "election=#{election.id} (#{election.name}) thrive_org=#{thrive.id}"
    counts = Hash.new(0)

    upsert_endorsement = lambda do |record, position|
      entry = { "org_id" => thrive.id, "org_name" => thrive.name,
                "position" => position, "source_url" => THRIVE_SOURCE }
      existing = Array(record.endorsements)
      if existing.any? { |x| x["org_id"] == thrive.id && x["position"] == position && x["source_url"] == THRIVE_SOURCE }
        return existing
      end
      existing.reject { |x| x["org_id"] == thrive.id } + [entry]
    end

    ActiveRecord::Base.transaction do
      RACES.each do |slug, cfg|
        race = election.races.find_or_initialize_by(slug: slug)
        race_was_new = race.new_record?
        race.assign_attributes(
          name: cfg[:name], jurisdiction: cfg[:jurisdiction], ocd_id: cfg[:ocd_id],
          status: "upcoming", race_type: "general", verified: true
        )
        race.save! if race.changed?
        counts[race_was_new ? :race_created : :race_reused] += 1
        puts "  #{race_was_new ? 'created' : 'reused '} race  #{slug}"

        cfg[:candidates].each do |name, party, role_title, bio, position|
          unless Person::PARTIES.include?(party)
            puts "  ! #{name} bad party #{party}"; counts[:errors] += 1; next
          end
          pslug = name.parameterize
          person = Person.find_or_initialize_by(slug: pslug)
          person_was_new = person.new_record?
          person.assign_attributes(name: name, party: party)
          person.save! if person.changed? || person_was_new
          counts[:person_created] += 1 if person_was_new

          cand = race.candidacies.find_or_initialize_by(person_id: person.id)
          cand_was_new = cand.new_record?
          cand.assign_attributes(party: party, role_title: role_title, bio: bio,
                                 is_incumbent: false, is_write_in: false, withdrew: false)
          cand.endorsements = upsert_endorsement.call(cand, position) if position
          cand.endorsements ||= []
          cand.save! if cand.changed? || cand_was_new
          counts[cand_was_new ? :candidacy_created : :candidacy_reused] += 1
          tag = position ? " [thrive:#{position}]" : ""
          puts "    #{cand_was_new ? '+' : '='} #{name.ljust(26)} #{party.ljust(20)}#{tag}"
        end
      end

      MEASURES.each do |identifier, slug, title, mtype, ocd, pos|
        m = election.ballot_measures.find_or_initialize_by(slug: slug)
        m_was_new = m.new_record?
        m.assign_attributes(identifier: identifier, title: title,
                            measure_type: mtype, status: "on_ballot", ocd_id: ocd)
        m.endorsements = upsert_endorsement.call(m, pos)
        m.endorsements ||= []
        m.save! if m.changed? || m_was_new
        counts[m_was_new ? :measure_created : :measure_reused] += 1
        puts "  #{m_was_new ? 'created' : 'reused '} measure #{identifier.ljust(11)} [thrive:#{pos}]"
      end

      raise ActiveRecord::Rollback if dry_run
    end

    puts "\nTotals: #{counts.inspect}"
    puts "(DRY RUN — rolled back, no writes)" if dry_run
  end
end
