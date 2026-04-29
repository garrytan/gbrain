require "test_helper"

class Admin::RacesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
    @election = elections(:november_2024)
    @race = races(:sf_mayor_2024)
  end

  test "destroy via turbo_stream removes race and returns turbo_stream" do
    assert_difference "Race.count", -1 do
      delete admin_election_race_path(@election, @race),
        headers: { "Accept" => "text/vnd.turbo-stream.html" }
    end

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "race_#{@race.id}", response.body
  end

  test "destroy via HTML removes race and redirects with flash" do
    assert_difference "Race.count", -1 do
      delete admin_election_race_path(@election, @race)
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Removed race", flash[:notice]
  end

  # ── Approve ──

  test "approve via turbo_stream sets verified and returns turbo_stream" do
    pending_race = @election.races.create!(
      name: "Pending Approval Race", jurisdiction: "San Francisco",
      verified: false, office: offices(:sf_mayor)
    )

    post approve_admin_election_race_path(@election, pending_race),
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
    assert pending_race.reload.verified
    assert_match "turbo-stream", response.body
  ensure
    pending_race&.destroy
  end

  test "approve via HTML redirects with flash" do
    pending_race = @election.races.create!(
      name: "Pending HTML Race", jurisdiction: "San Francisco",
      verified: false, office: offices(:sf_mayor)
    )

    post approve_admin_election_race_path(@election, pending_race)

    assert_redirected_to admin_election_path(@election)
    assert pending_race.reload.verified
    assert_match "Approved race", flash[:notice]
  ensure
    pending_race&.destroy
  end

  # ── Reject ──

  test "reject via turbo_stream destroys race" do
    pending_race = @election.races.create!(
      name: "Reject Me Race", jurisdiction: "San Francisco",
      verified: false, office: offices(:sf_mayor)
    )
    race_id = pending_race.id

    assert_difference "Race.count", -1 do
      post reject_admin_election_race_path(@election, pending_race),
        headers: { "Accept" => "text/vnd.turbo-stream.html" }
    end

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_nil Race.find_by(id: race_id)
  end

  test "reject via HTML destroys and redirects" do
    pending_race = @election.races.create!(
      name: "Reject HTML Race", jurisdiction: "San Francisco",
      verified: false, office: offices(:sf_mayor)
    )

    assert_difference "Race.count", -1 do
      post reject_admin_election_race_path(@election, pending_race)
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Rejected race", flash[:notice]
  end

  # ── Update ──

  test "update changes office name and generates race name with district" do
    patch admin_election_race_path(@election, @race), params: {
      race: { office_name: "Board of Supervisors", district_number: "6" }
    }

    @race.reload
    assert_equal "Board of Supervisors District 6", @race.name
    assert_equal "Board of Supervisors", @race.office.title
    assert_equal 6, @race.district_number
    assert_redirected_to admin_election_path(@election)
    assert_match "Updated race", flash[:notice]
  end

  test "update creates new office if office name does not exist" do
    novel_name = "Galactic Council #{SecureRandom.hex(4)}"

    assert_difference "Office.count", 1 do
      patch admin_election_race_path(@election, @race), params: {
        race: { office_name: novel_name }
      }
    end

    @race.reload
    assert_equal novel_name, @race.office.title
  end

  test "update changes race_type" do
    patch admin_election_race_path(@election, @race), params: {
      race: { race_type: "primary" }
    }

    assert_equal "primary", @race.reload.race_type
    assert_redirected_to admin_election_path(@election)
  end

  test "update without office_name only changes race_type" do
    original_office = @race.office
    patch admin_election_race_path(@election, @race), params: {
      race: { office_name: "", race_type: "special" }
    }

    @race.reload
    assert_equal "special", @race.race_type
    assert_equal original_office, @race.office
  end

  test "update preserves existing district_number when not provided" do
    @race.update_columns(district_number: 8)

    patch admin_election_race_path(@election, @race), params: {
      race: { office_name: "Board of Supervisors" }
    }

    assert_equal 8, @race.reload.district_number
    assert_equal "Board of Supervisors District 8", @race.name
  end

  # ── Create (preset-driven Add Race form) ──

  test "create with ca_assembly preset builds correct OCD ID and verified race" do
    assert_difference "@election.races.count", 1 do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "ca_assembly", district_number: "19", race_type: "general" }
      }
    end

    race = @election.races.order(:id).last
    assert_equal "ocd-division/country:us/state:ca/sldl:19", race.ocd_id
    assert_equal "assembly", race.district_type
    assert_equal 19, race.district_number
    assert_equal "State Assembly District 19", race.name
    assert race.verified?, "admin-created races skip the pending-review queue"
    assert_redirected_to admin_election_path(@election)
  end

  test "create with county_supervisor preset nests OCD under county" do
    post admin_election_races_path(@election), params: {
      race: { preset_key: "county_supervisor", county_slug: "san_francisco", district_number: "4", race_type: "general" }
    }

    race = @election.races.order(:id).last
    assert_equal "ocd-division/country:us/state:ca/county:san_francisco/council_district:4", race.ocd_id
    assert_equal "supervisor", race.district_type
  end

  test "create with city_council preset uses council OCD but citywide office district_type" do
    # Regression: Office::DISTRICT_TYPES doesn't include "council" — preset must map the
    # office row to "citywide" while keeping the race side at "council".
    assert_difference "@election.races.count", 1 do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "city_council", place_slug: "oakland", district_number: "3", race_type: "general" }
      }
    end

    race = @election.races.order(:id).last
    assert_equal "ocd-division/country:us/state:ca/place:oakland/council_district:3", race.ocd_id
    assert_equal "council", race.district_type
    assert_equal "citywide", race.office.district_type, "Office row stays citywide (council not in Office::DISTRICT_TYPES)"
  end

  test "create with ca_statewide preset accepts free-text office title" do
    post admin_election_races_path(@election), params: {
      race: { preset_key: "ca_statewide", office_title: "Governor of California", race_type: "general" }
    }

    race = @election.races.order(:id).last
    assert_equal "ocd-division/country:us/state:ca", race.ocd_id
    assert_equal "Governor of California", race.name
    assert_nil race.district_number
  end

  test "create with no preset_key shows alert and creates nothing" do
    assert_no_difference "Race.count" do
      post admin_election_races_path(@election), params: { race: { preset_key: "" } }
    end
    assert_match(/Pick a race kind/, flash[:alert])
  end

  test "create with districted preset and missing district_number shows alert" do
    assert_no_difference "Race.count" do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "ca_assembly", district_number: "" }
      }
    end
    assert_match(/needs a district number/, flash[:alert])
  end

  test "create rejects district_number of 0 (regression — to_i lets 0 through)" do
    assert_no_difference "Race.count" do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "ca_assembly", district_number: "0" }
      }
    end
    assert_match(/1 or higher/, flash[:alert])
  end

  test "create rejects negative district_number" do
    assert_no_difference "Race.count" do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "ca_assembly", district_number: "-1" }
      }
    end
    assert_match(/1 or higher/, flash[:alert])
  end

  test "create with county-scoped preset and no county_slug shows alert" do
    assert_no_difference "Race.count" do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "county_supervisor", district_number: "4" }
      }
    end
    assert_match(/Pick a county/, flash[:alert])
  end

  test "create with blank office_title for editable preset shows alert" do
    assert_no_difference "Race.count" do
      post admin_election_races_path(@election), params: {
        race: { preset_key: "ca_statewide", office_title: "   " }
      }
    end
    assert_match(/Office title is required/, flash[:alert])
  end
end
