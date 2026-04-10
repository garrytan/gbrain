require "test_helper"

class ElectionDeduplicationServiceTest < ActiveSupport::TestCase
  setup do
    @election = Election.create!(name: "Test Election", date: Date.new(2026, 6, 3))
    @jurisdiction = Jurisdiction.find_or_create_by!(code: "ca_sf", name: "San Francisco", jurisdiction_type: "municipal")
  end

  private

  def find_or_create_office!(title, district_type: "citywide", level: "municipal")
    Office.find_or_create_by!(title: title, jurisdiction: @jurisdiction) do |o|
      o.level = level
      o.district_type = district_type
    end
  end

  public

  # T1: Two pending races with same normalized office → auto-merge
  test "merges two pending races with variant office names" do
    office1 = find_or_create_office!("State Assembly", district_type: "assembly", level: "state")
    office2 = find_or_create_office!("California State Assembly", district_type: "assembly", level: "state")

    race1 = Race.create!(election: @election, name: "State Assembly District 19", office: office1,
                         jurisdiction: "San Francisco", district_number: 19, verified: false,
                         data_sources: { "vote_smart" => { "discovered_at" => "2026-03-01" } })
    race2 = Race.create!(election: @election, name: "CA State Assembly District 19", office: office2,
                         jurisdiction: "San Francisco", district_number: 19, verified: false,
                         data_sources: { "ballotpedia" => { "discovered_at" => "2026-03-02" } })

    person = Person.find_or_create_by!(name: "Jane Doe")
    Candidacy.create!(race: race1, person: person)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:races_merged]
    assert_equal 1, @election.races.reload.count
    surviving_race = @election.races.first
    assert_includes surviving_race.data_sources.keys, "vote_smart"
    assert_includes surviving_race.data_sources.keys, "ballotpedia"
    assert_equal 1, surviving_race.candidacies.count
  end

  # T2: Pending race matches verified race → pending destroyed, verified survives,
  #     but unverified candidacies are NOT promoted to the verified race.
  test "pending race matching verified race is destroyed without promoting candidates" do
    office = find_or_create_office!("State Assembly Dedup", district_type: "assembly", level: "state")

    Race.create!(election: @election, name: "State Assembly District 19", office: office,
                 jurisdiction: "San Francisco", district_number: 19, verified: true,
                 data_sources: { "vote_smart" => {} })
    pending_race = Race.create!(election: @election, name: "State Assembly D19", office: office,
                                jurisdiction: "San Francisco", district_number: 19, verified: false,
                                data_sources: { "ballotpedia" => {} })

    person = Person.find_or_create_by!(name: "Bob Smith")
    Candidacy.create!(race: pending_race, person: person)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:races_merged]
    assert_equal 1, @election.races.reload.count
    surviving = @election.races.first
    assert surviving.verified, "Verified race should survive"
    assert_equal 0, surviving.candidacies.count, "Unverified candidacies must not be promoted to verified race"
  end

  # T3: Ambiguous pair → stub LLM returns definite_duplicate → merge
  test "LLM classified definite_duplicate triggers merge" do
    # Use same normalized key (both normalize to "board of supervisors") but force LLM path
    office = find_or_create_office!("Board of Supervisors T3", district_type: "supervisor")

    Race.create!(election: @election, name: "Board of Supervisors D2", office: office,
                 jurisdiction: "San Francisco", district_number: 2, verified: false, data_sources: {})
    Race.create!(election: @election, name: "Board of Supervisors D2 copy", office: office,
                 jurisdiction: "San Francisco", district_number: 2, verified: false, data_sources: {})

    mock_response = {
      tool_use: [{
        input: {
          "classifications" => [{
            "group_index" => 1,
            "verdict" => "definite_duplicate",
            "canonical_index" => 1,
            "reasoning" => "Same office with different name format"
          }]
        }
      }]
    }
    LlmClient.any_instance.stubs(:chat).returns(mock_response)

    service = ElectionDeduplicationService.new(verbose: false)
    service.define_singleton_method(:deterministic_match?) { |_group| false }

    result = service.deduplicate!(election: @election)

    assert_equal 1, result[:stats][:races_merged]
    assert_equal 1, @election.races.reload.count
  end

  # T4: LLM returns not_duplicate → both records survive
  test "not_duplicate verdict leaves both records intact" do
    office = find_or_create_office!("Mayor T4")

    Race.create!(election: @election, name: "Mayor T4", office: office,
                 jurisdiction: "San Francisco", verified: false, data_sources: {})
    Race.create!(election: @election, name: "Mayor T4", office: office,
                 jurisdiction: "San Francisco", verified: false, data_sources: {})

    mock_response = {
      tool_use: [{
        input: {
          "classifications" => [{
            "group_index" => 1,
            "verdict" => "not_duplicate",
            "canonical_index" => 1,
            "reasoning" => "Different offices"
          }]
        }
      }]
    }
    LlmClient.any_instance.stubs(:chat).returns(mock_response)

    service = ElectionDeduplicationService.new(verbose: false)
    service.define_singleton_method(:deterministic_match?) { |_group| false }

    result = service.deduplicate!(election: @election)

    assert_equal 0, result[:stats][:races_merged]
    assert_equal 2, @election.races.reload.count
  end

  # T5: Candidacy conflict during race merge → skip gracefully
  test "handles candidacy conflict during race merge" do
    office = find_or_create_office!("State Senate T5", district_type: "senate", level: "state")

    race1 = Race.create!(election: @election, name: "State Senate District 11", office: office,
                         jurisdiction: "San Francisco", district_number: 11, verified: true, data_sources: {})
    race2 = Race.create!(election: @election, name: "State Senate D11", office: office,
                         jurisdiction: "San Francisco", district_number: 11, verified: false, data_sources: {})

    person = Person.find_or_create_by!(name: "Alice Johnson")
    Candidacy.create!(race: race1, person: person)
    Candidacy.create!(race: race2, person: person)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:races_merged]
    assert_equal 1, @election.races.reload.count
    assert_equal 1, person.candidacies.reload.count, "Duplicate candidacy should be destroyed"
  end

  # T6: Two people with middle initial difference → merge
  test "merges people with middle initial difference" do
    office = find_or_create_office!("Mayor T6")
    race = Race.create!(election: @election, name: "Mayor T6", office: office,
                        jurisdiction: "San Francisco", verified: true, data_sources: {})

    person1 = Person.create!(name: "John Smith Dedup")
    person2 = Person.create!(name: "John A. Smith Dedup")

    Candidacy.create!(race: race, person: person1)
    Candidacy.create!(race: race, person: person2)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:people_merged]
    remaining_people = Person.where(id: [person1.id, person2.id])
    assert_equal 1, remaining_people.count
    assert_equal 1, race.candidacies.reload.count
  end

  # T7: Person merge with candidacy on same race → conflict handled
  test "person merge handles candidacy conflict on same race" do
    office = find_or_create_office!("Mayor T7")
    race = Race.create!(election: @election, name: "Mayor T7", office: office,
                        jurisdiction: "San Francisco", verified: true, data_sources: {})

    person1 = Person.create!(name: "Bob Jones Dedup")
    person2 = Person.create!(name: "Bob Jones Dedup")

    Candidacy.create!(race: race, person: person1)
    Candidacy.create!(race: race, person: person2)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:people_merged]
    assert_equal 1, race.candidacies.reload.count
  end

  # T8: Two measures with identifier variant → merge
  test "merges ballot measures with identifier variants" do
    BallotMeasure.create!(election: @election, identifier: "Prop Z", title: "Housing Bond",
                          verified: false, data_sources: { "sf_elections" => {} })
    BallotMeasure.create!(election: @election, identifier: "Proposition Z", title: "Housing Bond Act",
                          verified: true, data_sources: { "ballotpedia" => {} },
                          plain_english_summary: "A bond for housing")

    result = ElectionDeduplicationService.new(verbose: true).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:measures_merged]
    assert_equal 1, @election.ballot_measures.reload.count
    surviving = @election.ballot_measures.first
    assert surviving.verified, "Verified measure should survive"
    assert_equal "A bond for housing", surviving.plain_english_summary
    assert_includes surviving.data_sources.keys, "sf_elections"
    assert_includes surviving.data_sources.keys, "ballotpedia"
  end

  # T9: Idempotent — running twice produces same result
  test "idempotent when run twice" do
    office = find_or_create_office!("State Assembly T9", district_type: "assembly", level: "state")

    Race.create!(election: @election, name: "State Assembly District 19", office: office,
                 jurisdiction: "San Francisco", district_number: 19, verified: false, data_sources: {})
    Race.create!(election: @election, name: "State Assembly D19", office: office,
                 jurisdiction: "San Francisco", district_number: 19, verified: false, data_sources: {})

    service1 = ElectionDeduplicationService.new(verbose: false)
    result1 = service1.deduplicate!(election: @election)
    assert_equal 1, result1[:stats][:races_merged]

    service2 = ElectionDeduplicationService.new(verbose: false)
    result2 = service2.deduplicate!(election: @election)
    assert_equal 0, result2[:stats][:races_merged]
    assert_equal 1, @election.races.reload.count
  end

  # T10: Results stored in election.metadata
  test "stores dedup results in election metadata" do
    office = find_or_create_office!("State Assembly T10", district_type: "assembly", level: "state")

    Race.create!(election: @election, name: "State Assembly District 19", office: office,
                 jurisdiction: "San Francisco", district_number: 19, verified: false, data_sources: {})
    Race.create!(election: @election, name: "State Assembly D19", office: office,
                 jurisdiction: "San Francisco", district_number: 19, verified: false, data_sources: {})

    ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    @election.reload
    dedup_data = @election.metadata["last_dedup"]
    assert dedup_data.present?, "metadata should contain last_dedup"
    assert dedup_data["ran_at"].present?
    assert dedup_data["stats"].present?
    assert dedup_data["removed_duplicates"].is_a?(Array)
    assert_equal 1, dedup_data["removed_duplicates"].size
  end

  # T11: No duplicates found → no changes, no LLM call
  test "no duplicates does nothing and makes no LLM call" do
    office1 = find_or_create_office!("Mayor T11")
    office2 = find_or_create_office!("City Attorney T11")

    Race.create!(election: @election, name: "Mayor T11", office: office1,
                 jurisdiction: "San Francisco", verified: true, data_sources: {})
    Race.create!(election: @election, name: "City Attorney T11", office: office2,
                 jurisdiction: "San Francisco", verified: true, data_sources: {})

    LlmClient.any_instance.expects(:chat).never

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 0, result[:stats][:races_merged]
    assert_equal 0, result[:stats][:people_merged]
    assert_equal 0, result[:stats][:measures_merged]
    assert_empty result[:removed_duplicates]
  end

  # T12: Same office title + district in different jurisdictions must NOT merge
  test "does not merge same-named races from different jurisdictions" do
    sf_jurisdiction = Jurisdiction.find_or_create_by!(code: "ca_sf", name: "San Francisco", jurisdiction_type: "municipal")
    riverside_jurisdiction = Jurisdiction.find_or_create_by!(code: "ca_riverside", name: "Riverside", jurisdiction_type: "municipal")

    sf_office = Office.find_or_create_by!(title: "Board of Supervisors", jurisdiction: sf_jurisdiction) do |o|
      o.level = "municipal"
      o.district_type = "supervisor"
      o.ocd_id = "ocd-division/country:us/state:ca/county:san_francisco"
    end
    riverside_office = Office.find_or_create_by!(title: "Board of Supervisors", jurisdiction: riverside_jurisdiction) do |o|
      o.level = "municipal"
      o.district_type = "supervisor"
      o.ocd_id = "ocd-division/country:us/state:ca/county:riverside"
    end

    sf_race = Race.create!(election: @election, name: "Board of Supervisors District 2", office: sf_office,
                           jurisdiction: "San Francisco", district_number: 2, verified: true,
                           ocd_id: "ocd-division/country:us/state:ca/county:san_francisco/council_district:2",
                           data_sources: {})
    riverside_race = Race.create!(election: @election, name: "Board of Supervisors District 2", office: riverside_office,
                                  jurisdiction: "Riverside", district_number: 2, verified: false,
                                  ocd_id: "ocd-division/country:us/state:ca/county:riverside/council_district:2",
                                  data_sources: {})

    sf_person = Person.find_or_create_by!(name: "Stephen Sherrill Dedup")
    riverside_person = Person.find_or_create_by!(name: "Karen Spiegel Dedup")
    Candidacy.create!(race: sf_race, person: sf_person)
    Candidacy.create!(race: riverside_race, person: riverside_person)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 0, result[:stats][:races_merged], "Races from different jurisdictions must not merge"
    assert_equal 2, @election.races.reload.count
    assert_equal 1, sf_race.candidacies.reload.count
    assert_equal 1, riverside_race.candidacies.reload.count
  end

  # T13: Merging unverified race into verified must not promote unverified candidacies
  test "does not promote unverified candidacies into verified race" do
    office = find_or_create_office!("State Assembly T13", district_type: "assembly", level: "state")

    verified_race = Race.create!(election: @election, name: "State Assembly District 19", office: office,
                                 jurisdiction: "San Francisco", district_number: 19, verified: true,
                                 data_sources: {})
    unverified_race = Race.create!(election: @election, name: "State Assembly D19", office: office,
                                   jurisdiction: "San Francisco", district_number: 19, verified: false,
                                   data_sources: {})

    verified_person = Person.find_or_create_by!(name: "Real Candidate Dedup")
    unverified_person = Person.find_or_create_by!(name: "Unreviewed Candidate Dedup")
    Candidacy.create!(race: verified_race, person: verified_person)
    Candidacy.create!(race: unverified_race, person: unverified_person)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:races_merged]
    assert_equal 1, @election.races.reload.count
    surviving = @election.races.first
    assert surviving.verified, "Verified race should survive"
    assert_equal 1, surviving.candidacies.count, "Only the verified candidate should remain"
    assert_equal "Real Candidate Dedup", surviving.candidacies.first.person.name
  end

  # T14: Two unverified races merge normally (candidacies transfer)
  test "merging two unverified races transfers candidacies normally" do
    office = find_or_create_office!("State Assembly T14", district_type: "assembly", level: "state")

    race1 = Race.create!(election: @election, name: "State Assembly District 19", office: office,
                         jurisdiction: "San Francisco", district_number: 19, verified: false,
                         data_sources: { "vote_smart" => {} })
    race2 = Race.create!(election: @election, name: "State Assembly D19", office: office,
                         jurisdiction: "San Francisco", district_number: 19, verified: false,
                         data_sources: { "ballotpedia" => {} })

    person1 = Person.find_or_create_by!(name: "Zhang Wei Dedup")
    person2 = Person.find_or_create_by!(name: "Maria Santos Dedup")
    Candidacy.create!(race: race1, person: person1)
    Candidacy.create!(race: race2, person: person2)

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 1, result[:stats][:races_merged]
    assert_equal 0, result[:stats][:people_merged], "Distinct people should not merge"
    surviving = @election.races.reload.first
    assert_equal 2, surviving.candidacies.count, "Both candidacies should transfer when both races unverified"
  end

  # T15: Race with OCD ID but no duplicates should not fall through to Phase 1
  test "race with unique OCD ID is excluded from dedup_key grouping" do
    office = find_or_create_office!("Board of Supervisors T15", district_type: "supervisor")

    # Two races with same office/district but different OCD IDs (different jurisdictions)
    Race.create!(election: @election, name: "Board of Supervisors District 5", office: office,
                 jurisdiction: "San Francisco", district_number: 5, verified: true,
                 ocd_id: "ocd-division/country:us/state:ca/county:san_francisco/council_district:5",
                 data_sources: {})
    Race.create!(election: @election, name: "Board of Supervisors District 5", office: office,
                 jurisdiction: "Oakland", district_number: 5, verified: false,
                 ocd_id: "ocd-division/country:us/state:ca/place:oakland/council_district:5",
                 data_sources: {})

    result = ElectionDeduplicationService.new(verbose: false).deduplicate!(election: @election)

    assert_equal 0, result[:stats][:races_merged], "Races with different OCD IDs should never merge"
    assert_equal 2, @election.races.reload.count
  end
end
