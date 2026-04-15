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

  # ── Create uses OCD-derived jurisdiction (not jurisdiction FK name) ──

  test "create sets jurisdiction from office OCD ID, not jurisdiction FK name" do
    office = offices(:sf_mayor)
    post admin_election_races_path(@election), params: {
      race: { office_id: office.id, race_type: "general", district_number: "" }
    }

    created = @election.races.where(office: office).order(:id).last
    assert_equal "San Francisco", created.jurisdiction, "jurisdiction should come from OCD ID derivation"
  ensure
    created&.destroy
  end

  test "create falls back to 'Unknown' when office has no OCD ID and no derivable display" do
    office = Office.create!(
      title: "Orphan Office",
      slug: "orphan-office-#{SecureRandom.hex(4)}",
      jurisdiction: jurisdictions(:san_francisco),
      level: "municipal"
    )

    post admin_election_races_path(@election), params: {
      race: { office_id: office.id, race_type: "general", district_number: "" }
    }

    created = @election.races.where(office: office).order(:id).last
    # With nil ocd_id, jurisdiction_display returns nil, and the controller's
    # || "Unknown" fallback kicks in.
    assert_equal "Unknown", created.jurisdiction
  ensure
    created&.destroy
    office&.destroy
  end
end
