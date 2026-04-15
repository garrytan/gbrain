require "test_helper"

class ElectionImportServiceTest < ActiveSupport::TestCase
  setup do
    @jurisdiction = jurisdictions(:san_francisco)
    @office = offices(:sf_board_of_supervisors)
    @election = Election.find_or_create_by!(date: Date.new(2026, 11, 3)) do |e|
      e.name = "November 3, 2026 Election"
    end
  end

  test "import_candidacy saves ballotpedia_url on person" do
    candidacy = ElectionImportService.import_candidacy(
      race: create_test_race,
      name: "Test Candidate",
      party: "Nonpartisan",
      ballotpedia_url: "https://ballotpedia.org/Test_Candidate"
    )

    assert_equal "https://ballotpedia.org/Test_Candidate", candidacy.person.ballotpedia_url
  end

  test "import_candidacy does not overwrite existing ballotpedia_url" do
    person = Person.create!(name: "Existing Person", party: "Democrat", ballotpedia_url: "https://ballotpedia.org/Original")

    candidacy = ElectionImportService.import_candidacy(
      race: create_test_race,
      name: "Existing Person",
      party: "Democrat",
      ballotpedia_url: "https://ballotpedia.org/New_URL"
    )

    assert_equal "https://ballotpedia.org/Original", candidacy.person.reload.ballotpedia_url
  end

  test "import_race saves ballotpedia_url on race" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 2,
      status: "upcoming",
      ballotpedia_url: "https://ballotpedia.org/SF_D2_2026"
    )

    assert_equal "https://ballotpedia.org/SF_D2_2026", race.ballotpedia_url
  end

  # ── OCD ID population ──

  test "import_race sets ocd_id for supervisor race" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 5,
      status: "upcoming"
    )

    assert_equal "ocd-division/country:us/state:ca/county:san_francisco/council_district:5", race.ocd_id
  end

  test "import_race sets ocd_id for assembly race" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "State Assembly",
      jurisdiction_code: "ca",
      district_number: 17,
      status: "upcoming"
    )

    assert_equal "ocd-division/country:us/state:ca/sldl:17", race.ocd_id
  end

  test "import_race sets ocd_id for citywide SF race" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Mayor",
      jurisdiction_code: "ca_sf",
      status: "upcoming"
    )

    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", race.ocd_id
  end

  test "import_race sets nil ocd_id for DCCC" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "DCCC Member",
      jurisdiction_code: "ca_sf",
      district_type: "dccc",
      status: "upcoming"
    )

    assert_nil race.ocd_id
  end

  # ── find_or_create_office! OCD-ID-driven lookup (Commit 4 regression tests) ──

  test "find_or_create_office finds office by OCD ID alone" do
    existing = Office.find_by(title: "Board of Supervisors",
                              ocd_id: "ocd-division/country:us/state:ca/place:san_francisco")
    assert existing

    office = ElectionImportService.send(:find_or_create_office!,
      "Board of Supervisors",
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco")

    assert_equal existing.id, office.id
  end

  test "find_or_create_office creates new office with jurisdiction FK for NOT NULL constraint" do
    ocd = "ocd-division/country:us/state:ca/place:oakland"
    Office.where(title: "Test OAK Office").destroy_all

    assert_difference "Office.count", 1 do
      office = ElectionImportService.send(:find_or_create_office!,
        "Test OAK Office", ocd_id: ocd)
      assert_equal ocd, office.ocd_id
      assert_not_nil office.jurisdiction_id, "jurisdiction_id is NOT NULL — FK must be populated"
    end
  end

  # ── Race dedup_key uses office OCD ID when race OCD ID is missing ──

  test "dedup_key falls back to office ocd_id when race ocd_id missing" do
    office = offices(:sf_board_of_supervisors)
    race = Race.new(name: "Board of Supervisors", office: office, district_number: 3, ocd_id: nil)
    key = race.dedup_key
    # Third element is the jurisdiction key — should be office's OCD ID, not jurisdiction_id
    assert_equal office.ocd_id, key[2], "dedup_key should fall back to office.ocd_id not office.jurisdiction_id"
  end

  # ── Election year filter (root cause regression test) ──

  test "import_election rejects historical year" do
    # Use a historical date that isn't in the fixture set (2020-03-01).
    Election.where(date: Date.new(2020, 3, 1)).destroy_all
    assert_no_difference "Election.count" do
      result = ElectionImportService.import_election(
        jurisdiction_code: "ca_sf",
        year: 2020,
        month: 3,
        day: 1,
        name: "March 1, 2020 Election"
      )
      assert_nil result, "Historical elections (2020) should be rejected"
    end
  end

  test "import_election rejects premature future year" do
    Election.where(date: Date.new(2030, 11, 7)).destroy_all
    assert_no_difference "Election.count" do
      result = ElectionImportService.import_election(
        jurisdiction_code: "ca_sf",
        year: 2030,
        month: 11,
        day: 7,
        name: "November 7, 2030 Election"
      )
      assert_nil result, "Premature elections (2030+) should be rejected"
    end
  end

  test "import_election accepts current year" do
    result = ElectionImportService.import_election(
      jurisdiction_code: "ca_sf",
      year: Date.current.year,
      month: 6,
      day: 2,
      name: "Test Election"
    )
    assert_not_nil result
    assert_equal "Test Election", result.name
  end

  test "import_election accepts next year" do
    result = ElectionImportService.import_election(
      jurisdiction_code: "ca_sf",
      year: Date.current.year + 1,
      month: 6,
      day: 2,
      name: "Next Year Election"
    )
    assert_not_nil result
  end

  # ── Titleize fix for Sj/Oak/Lb (regression tests) ──

  test "find_or_create_jurisdiction expands sj slug to San Jose" do
    Jurisdiction.where(code: "ca_sj").destroy_all
    ElectionImportService.send(:find_or_create_jurisdiction_for_compat!, "ca_sj")
    j = Jurisdiction.find_by(code: "ca_sj")
    assert_equal "San Jose", j.name
  end

  test "find_or_create_jurisdiction expands oak slug to Oakland" do
    Jurisdiction.where(code: "ca_oak").destroy_all
    ElectionImportService.send(:find_or_create_jurisdiction_for_compat!, "ca_oak")
    j = Jurisdiction.find_by(code: "ca_oak")
    assert_equal "Oakland", j.name
  end

  test "find_or_create_jurisdiction expands lb slug to Long Beach" do
    Jurisdiction.where(code: "ca_lb").destroy_all
    ElectionImportService.send(:find_or_create_jurisdiction_for_compat!, "ca_lb")
    j = Jurisdiction.find_by(code: "ca_lb")
    assert_equal "Long Beach", j.name
  end

  test "find_or_create_jurisdiction handles full slug without expansion" do
    Jurisdiction.where(code: "ca_pasadena").destroy_all
    ElectionImportService.send(:find_or_create_jurisdiction_for_compat!, "ca_pasadena")
    j = Jurisdiction.find_by(code: "ca_pasadena")
    assert_equal "Pasadena", j.name
  end

  # ── Race name construction (regression tests) ──

  test "import_race does not double District N when office_title already contains it" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "City Council District 3",
      jurisdiction_code: "ca_sf",
      district_number: 3,
      status: "upcoming"
    )

    assert_equal "City Council District 3", race.name
    refute_match(/district\s+3.*district\s+3/i, race.name)
  end

  test "import_race does not falsely match District 2 inside District 12" do
    # Edge case: office_title contains "District 13" but district_number is 3.
    # The regex boundary check must NOT treat "3" inside "13" as a match.
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "District 13",
      jurisdiction_code: "ca_sf",
      district_number: 3,
      status: "upcoming"
    )

    # Different districts → both should appear in the name
    assert_equal "District 13 District 3", race.name
  end

  test "import_race does not double when office_title has Division N" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Imperial Irrigation District Board Division 1",
      jurisdiction_code: "ca_sf",
      district_number: 1,
      status: "upcoming"
    )
    assert_equal "Imperial Irrigation District Board Division 1", race.name
  end

  test "import_race does not double when office_title has Trustee Area N" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "School Board Trustee Area 6",
      jurisdiction_code: "ca_sf",
      district_number: 6,
      status: "upcoming"
    )
    assert_equal "School Board Trustee Area 6", race.name
  end

  test "import_race does not double when office_title has Ward N" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "City Council Ward 3",
      jurisdiction_code: "ca_sf",
      district_number: 3,
      status: "upcoming"
    )
    assert_equal "City Council Ward 3", race.name
  end

  test "import_race appends District N when office_title lacks it" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 7,
      status: "upcoming"
    )

    assert_equal "Board of Supervisors District 7", race.name
  end

  # ── import_incumbent OCD-based lookup (Commit 4 regression test) ──

  test "import_incumbent looks up office by OCD ID not jurisdiction FK" do
    # Seed an Office with both a jurisdiction FK (fixture has one) and an OCD ID
    # matching SF. import_incumbent should find it via ocd_id alone.
    office = offices(:sf_board_of_supervisors)
    person = Person.find_or_create_by!(name: "Test Incumbent")

    incumbent = ElectionImportService.import_incumbent(
      person_name: "Test Incumbent",
      office_title: office.title,
      jurisdiction_code: "ca_sf",
      district_number: nil,
      term_start: Date.current,
      term_end: Date.current + 4.years
    )

    assert_equal office.id, incumbent.office_id
    assert_equal person.id, incumbent.person_id
  end

  test "find_or_create_office! raises without ocd_id" do
    assert_raises(ArgumentError, /requires ocd_id/) do
      ElectionImportService.find_or_create_office!("Loose Office")
    end
  end

  test "find_or_create_office! exposes public API for admin controller" do
    # Regression for the .send(:find_or_create_office!, ...) private-method hack.
    # The method must be callable as a public class method.
    assert_respond_to ElectionImportService, :find_or_create_office!
    office = ElectionImportService.find_or_create_office!(
      "Controller Public API Test Office",
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco"
    )
    assert office.persisted?
    assert_equal "Controller Public API Test Office", office.title
  end

  test "import_race backfills ocd_id on re-import" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 3,
      status: "upcoming"
    )
    race.update_columns(ocd_id: nil)

    ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 3,
      status: "upcoming"
    )

    assert_equal "ocd-division/country:us/state:ca/county:san_francisco/council_district:3", race.reload.ocd_id
  end

  test "import_ballot_measure sets ocd_id for SF measure" do
    measure = ElectionImportService.import_ballot_measure(
      election: @election,
      identifier: "Prop OCD",
      title: "OCD Test Measure",
      jurisdiction_code: "ca_sf"
    )

    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", measure.ocd_id
  end

  test "import_ballot_measure sets ocd_id for statewide measure" do
    measure = ElectionImportService.import_ballot_measure(
      election: @election,
      identifier: "Prop State",
      title: "State Measure",
      jurisdiction_code: "ca"
    )

    assert_equal "ocd-division/country:us/state:ca", measure.ocd_id
  end

  test "import_ballot_measure sets nil ocd_id for national" do
    measure = ElectionImportService.import_ballot_measure(
      election: @election,
      identifier: "National Q",
      title: "National Measure",
      jurisdiction_code: "us"
    )

    assert_nil measure.ocd_id
  end

  # ── import_election ──

  test "import_election creates new election by date" do
    # Use current year (in-window) to avoid year-filter rejection.
    # Delete any existing fixture election for this date first.
    Election.where(date: Date.new(Date.current.year, 6, 7)).destroy_all
    assert_difference "Election.count", 1 do
      election = ElectionImportService.import_election(
        jurisdiction_code: "ca_sf",
        year: Date.current.year, month: 6, day: 7,
        name: "June Primary"
      )
      assert_equal Date.new(Date.current.year, 6, 7), election.date
      assert_equal "June Primary", election.name
    end
  end

  test "import_election is idempotent by date" do
    Election.where(date: Date.new(Date.current.year, 6, 7)).destroy_all
    ElectionImportService.import_election(
      jurisdiction_code: "ca_sf",
      year: Date.current.year, month: 6, day: 7,
      name: "June Primary"
    )

    assert_no_difference "Election.count" do
      election = ElectionImportService.import_election(
        jurisdiction_code: "ca_sf",
        year: Date.current.year, month: 6, day: 7,
        name: "Different Name"
      )
      assert_equal "June Primary", election.name
    end
  end

  # ── import_ballot_measure ──

  test "import_ballot_measure creates measure with all fields" do
    measure = ElectionImportService.import_ballot_measure(
      election: @election,
      identifier: "Prop Z",
      title: "Test Measure",
      jurisdiction_code: "ca_sf",
      summary: "Official summary text",
      result: "passed",
      yes_votes: 100_000,
      no_votes: 50_000,
      yes_pct: 66.7,
      no_pct: 33.3,
      measure_type: "bond",
      placed_by: "legislature",
      status: "on_ballot",
      ballotpedia_url: "https://ballotpedia.org/PropZ",
      scope_key: "local_exec",
      scope_value: "SAN FRANCISCO"
    )

    assert_equal "Prop Z", measure.identifier
    assert_equal "Test Measure", measure.title
    assert_equal "Official summary text", measure.official_summary
    assert_equal "passed", measure.result
    assert_equal 100_000, measure.yes_votes
    assert_equal 50_000, measure.no_votes
    assert_equal "bond", measure.measure_type
    assert_equal "legislature", measure.placed_by
    assert_equal "on_ballot", measure.status
    assert_equal "https://ballotpedia.org/PropZ", measure.ballotpedia_url
    assert_equal "local_exec", measure.scope_key
    assert_equal "SAN FRANCISCO", measure.scope_value
  end

  test "import_ballot_measure is idempotent by election and identifier" do
    ElectionImportService.import_ballot_measure(
      election: @election, identifier: "Prop Z", title: "First Title"
    )

    assert_no_difference "BallotMeasure.count" do
      ElectionImportService.import_ballot_measure(
        election: @election, identifier: "Prop Z", title: "Second Title"
      )
    end
  end

  test "import_ballot_measure updates fields on re-import" do
    measure = ElectionImportService.import_ballot_measure(
      election: @election, identifier: "Prop Z", title: "Original Title",
      summary: "Original summary"
    )

    ElectionImportService.import_ballot_measure(
      election: @election, identifier: "Prop Z", title: "Original Title",
      summary: "Updated summary"
    )

    assert_equal "Updated summary", measure.reload.official_summary
  end

  # ── set_winner ──

  test "set_winner marks candidacy and sets race to certified" do
    race = create_test_race
    person = Person.create!(name: "Winner Person", party: "Democrat")
    Candidacy.create!(race: race, person: person)

    candidacy = ElectionImportService.set_winner(race: race, winner_name: "Winner Person")

    assert_equal "certified", race.reload.status
    assert_equal candidacy.id, race.results["winner_id"]
  end

  test "set_winner raises RecordNotFound for unknown person" do
    race = create_test_race

    assert_raises(ActiveRecord::RecordNotFound) do
      ElectionImportService.set_winner(race: race, winner_name: "Nobody")
    end
  end

  # ── import_incumbent ──

  test "import_incumbent creates incumbent record" do
    incumbent = ElectionImportService.import_incumbent(
      person_name: "New Incumbent",
      office_title: "Mayor",
      jurisdiction_code: "ca_sf",
      term_start: Date.new(2025, 1, 8),
      term_end: Date.new(2029, 1, 8),
      status: "active"
    )

    assert_equal "New Incumbent", incumbent.person.name
    assert_equal offices(:sf_mayor), incumbent.office
    assert_equal Date.new(2025, 1, 8), incumbent.term_start
    assert_equal Date.new(2029, 1, 8), incumbent.term_end
  end

  test "import_incumbent is idempotent" do
    ElectionImportService.import_incumbent(
      person_name: "Repeat Incumbent",
      office_title: "Mayor",
      jurisdiction_code: "ca_sf",
      term_start: Date.new(2025, 1, 8),
      term_end: Date.new(2029, 1, 8)
    )

    assert_no_difference "Incumbent.count" do
      ElectionImportService.import_incumbent(
        person_name: "Repeat Incumbent",
        office_title: "Mayor",
        jurisdiction_code: "ca_sf",
        term_start: Date.new(2025, 1, 8),
        term_end: Date.new(2029, 1, 8)
      )
    end
  end

  # ── infer_district_type (via import_race) ──

  test "import_race infers supervisor district type for Board of Supervisors" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 2,
      status: "upcoming"
    )

    assert_equal "supervisor", race.district_type
  end

  test "infer_district_type returns assembly for State Assembly" do
    assert_equal "assembly", ElectionImportService.send(:infer_district_type, "State Assembly District 17")
  end

  test "infer_district_type returns senate for State Senate" do
    assert_equal "senate", ElectionImportService.send(:infer_district_type, "State Senate District 11")
  end

  test "infer_district_type returns congressional for U.S. House" do
    assert_equal "congressional", ElectionImportService.send(:infer_district_type, "U.S. House District 11")
  end

  test "infer_district_type returns bart for BART Director" do
    assert_equal "bart", ElectionImportService.send(:infer_district_type, "BART Director District 7")
  end

  test "import_race defaults to citywide for non-district office" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Mayor",
      jurisdiction_code: "ca_sf",
      status: "upcoming"
    )

    assert_equal "citywide", race.district_type
  end

  test "import_race auto-creates unknown office" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "City Comptroller",
      jurisdiction_code: "ca_sf",
      status: "upcoming"
    )

    assert_equal "City Comptroller", race.office.title
    assert_equal "citywide", race.district_type
  end

  test "import_race auto-creates unknown jurisdiction" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Mayor",
      jurisdiction_code: "ca_oak",
      status: "upcoming"
    )

    assert_equal "ca_oak", race.office.jurisdiction.code
  end

  # ── verified gate ──

  test "import_race defaults to verified true" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 11,
      status: "upcoming"
    )

    assert race.verified?
  end

  test "import_race can set verified false for discovery" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 12,
      status: "upcoming",
      verified: false
    )

    assert_not race.verified?
  end

  test "import_ballot_measure defaults to verified true" do
    measure = ElectionImportService.import_ballot_measure(
      election: @election,
      identifier: "Prop Verified",
      title: "Test Measure"
    )

    assert measure.verified?
  end

  test "import_ballot_measure can set verified false for discovery" do
    measure = ElectionImportService.import_ballot_measure(
      election: @election,
      identifier: "Prop Discovery",
      title: "Discovered Measure",
      verified: false
    )

    assert_not measure.verified?
  end

  # ── data_sources ──

  test "import_race merges data_sources" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 13,
      status: "upcoming",
      data_sources: { "vote_smart" => { "discovered_at" => "2026-03-10" } }
    )

    assert_equal "2026-03-10", race.data_sources.dig("vote_smart", "discovered_at")
  end

  test "import_candidacy saves vote_smart_id" do
    candidacy = ElectionImportService.import_candidacy(
      race: create_test_race,
      name: "VS Candidate",
      vote_smart_id: 99999
    )

    assert_equal 99999, candidacy.person.vote_smart_id
  end

  private

  def create_test_race
    Race.find_or_create_by!(
      election: @election,
      office: @office,
      district_number: 99
    ) do |r|
      r.name = "Board of Supervisors District 99"
      r.jurisdiction = @jurisdiction.name
      r.district_type = "supervisor"
      r.status = "upcoming"
    end
  end
end
