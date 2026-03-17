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
    assert_difference "Election.count", 1 do
      election = ElectionImportService.import_election(
        jurisdiction_code: "ca_sf",
        year: 2028, month: 6, day: 7,
        name: "June 2028 Primary"
      )
      assert_equal Date.new(2028, 6, 7), election.date
      assert_equal "June 2028 Primary", election.name
    end
  end

  test "import_election is idempotent by date" do
    ElectionImportService.import_election(
      jurisdiction_code: "ca_sf",
      year: 2028, month: 6, day: 7,
      name: "June 2028 Primary"
    )

    assert_no_difference "Election.count" do
      election = ElectionImportService.import_election(
        jurisdiction_code: "ca_sf",
        year: 2028, month: 6, day: 7,
        name: "Different Name"
      )
      assert_equal "June 2028 Primary", election.name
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
