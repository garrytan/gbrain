require "test_helper"

class ElectionAdminCrudTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
    @election = elections(:november_2024)
  end

  # ── Election Create ──

  test "create election with valid params redirects to show" do
    assert_difference "Election.count", 1 do
      post admin_elections_path, params: {
        election: { name: "June 2027 Primary", date: "2027-06-01" }
      }
    end

    election = Election.last
    assert_redirected_to admin_election_path(election)
    assert_equal "June 2027 Primary", election.name
    assert_equal Date.new(2027, 6, 1), election.date
    assert_equal "Election created.", flash[:notice]
  end

  test "create election with missing name shows flash alert" do
    assert_no_difference "Election.count" do
      post admin_elections_path, params: {
        election: { name: "", date: "2027-06-01" }
      }
    end

    assert_redirected_to admin_elections_path
    assert_match "Name can't be blank", flash[:alert]
  end

  test "create election with duplicate date shows flash alert" do
    assert_no_difference "Election.count" do
      post admin_elections_path, params: {
        election: { name: "Duplicate Date Election", date: @election.date }
      }
    end

    assert_redirected_to admin_elections_path
    assert_match "Date has already been taken", flash[:alert]
  end

  # ── Race Create ──

  test "create race with city_office preset and free-text title creates citywide race" do
    assert_difference "Race.count", 1 do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "city_office", place_slug: "san_francisco", office_title: "Mayor", race_type: "general" }
      }
    end

    race = Race.last
    assert_redirected_to admin_election_path(@election)
    assert_equal "Mayor", race.name
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", race.ocd_id
    assert_equal "San Francisco", race.jurisdiction
    assert_equal "general", race.race_type
    assert_equal "upcoming", race.status
  end

  test "create race with county_supervisor preset generates correct name and OCD ID" do
    assert_difference "Race.count", 1 do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "county_supervisor", county_slug: "san_francisco", district_number: "3", race_type: "general" }
      }
    end

    race = Race.last
    assert_equal "Board of Supervisors District 3", race.name
    assert_equal 3, race.district_number
    assert_equal "ocd-division/country:us/state:ca/county:san_francisco/council_district:3", race.ocd_id
  end

  test "create race with missing preset_key shows flash alert" do
    assert_no_difference "Race.count" do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "" }
      }
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Pick a race kind", flash[:alert]
  end

  # ── Candidacy Create ──

  test "create candidacy with new person creates person and candidacy" do
    race = races(:sf_mayor_2024)

    assert_difference ["Person.count", "Candidacy.count"], 1 do
      post admin_election_candidacies_path(@election), params: {
        candidacy: { race_id: race.id, person_name: "Jane Doe", party: "democrat", is_incumbent: "0" }
      }
    end

    person = Person.find_by(name: "Jane Doe")
    assert_not_nil person
    assert_equal "democrat", person.party
    assert_redirected_to admin_election_path(@election)
    assert_match "Added Jane Doe", flash[:notice]
  end

  test "create candidacy with existing person reuses person" do
    race = races(:sf_d6_2024)
    existing_person = people(:daniel_lurie)

    assert_no_difference "Person.count" do
      assert_difference "Candidacy.count", 1 do
        post admin_election_candidacies_path(@election), params: {
          candidacy: { race_id: race.id, person_name: existing_person.name, party: "", is_incumbent: "0" }
        }
      end
    end

    assert_redirected_to admin_election_path(@election)
  end

  test "create candidacy with missing race shows flash alert" do
    assert_no_difference "Candidacy.count" do
      post admin_election_candidacies_path(@election), params: {
        candidacy: { race_id: 0, person_name: "Nobody" }
      }
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Race not found", flash[:alert]
  end

  # ── Ballot Measure Create ──

  test "create ballot measure with valid params" do
    assert_difference "BallotMeasure.count", 1 do
      post admin_election_ballot_measures_path(@election), params: {
        ballot_measure: {
          identifier: "Prop Z",
          title: "Test Measure",
          jurisdiction_id: jurisdictions(:san_francisco).id,
          measure_type: "bond",
          status: "on_ballot",
          placed_by: "legislature"
        }
      }
    end

    measure = BallotMeasure.last
    assert_redirected_to admin_election_path(@election)
    assert_equal "Prop Z", measure.identifier
    assert_equal "Test Measure", measure.title
    assert_equal "bond", measure.measure_type
    assert_equal "Created ballot measure: Prop Z.", flash[:notice]
  end

  test "create ballot measure with missing identifier shows flash alert" do
    assert_no_difference "BallotMeasure.count" do
      post admin_election_ballot_measures_path(@election), params: {
        ballot_measure: { identifier: "", title: "Missing Identifier" }
      }
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Identifier can't be blank", flash[:alert]
  end

  test "create ballot measure with missing title shows flash alert" do
    assert_no_difference "BallotMeasure.count" do
      post admin_election_ballot_measures_path(@election), params: {
        ballot_measure: { identifier: "Prop ZZ", title: "" }
      }
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Title can't be blank", flash[:alert]
  end

  # ── Show page loads forms ──

  test "show page renders add forms" do
    get admin_election_path(@election)
    assert_response :success
    assert_match "+ Add Race", response.body
    assert_match "+ Add Ballot Measure", response.body
    # "+ Add Candidate" lives inside the per-race body partial which loads lazily
    # via Turbo Frame on <details> toggle. Verify via the body endpoint.
    race = @election.races.first
    get body_admin_election_race_path(@election, race)
    assert_response :success
    assert_match "+ Add Candidate", response.body
  end

  test "index page renders new election form" do
    get admin_elections_path
    assert_response :success
    assert_match "+ New Election", response.body
  end
end
