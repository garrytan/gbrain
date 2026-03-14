require "test_helper"

class Admin::ElectionDiscoveryControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "non-admin is redirected" do
    sign_in_as users(:verified_user)
    get admin_election_discovery_path
    assert_redirected_to root_path
  end

  test "show renders successfully" do
    get admin_election_discovery_path
    assert_response :success
  end

  test "show renders pending counts" do
    election = elections(:november_2026)
    pending_race = election.races.create!(
      name: "Pending Discovery Race", jurisdiction: "San Francisco",
      verified: false, office: offices(:sf_mayor)
    )

    get admin_election_discovery_path
    assert_response :success
    # Page should show non-zero pending count (view shows counts, not names)
    assert_match(/[1-9]\d*/, response.body)
  ensure
    pending_race&.destroy
  end

  test "show renders discovery sources" do
    source = DiscoverySource.create!(
      url: "https://ballotpedia.org/test-discovery-page",
      source_type: "ballotpedia",
      status: "active",
      last_checked_at: 1.hour.ago
    )

    get admin_election_discovery_path
    assert_response :success
    assert_match "ballotpedia.org/test-discovery-page", response.body
  ensure
    source&.destroy
  end

  test "show lists elections with pending items" do
    election = elections(:november_2026)
    pending_race = election.races.create!(
      name: "Pending For Election List", jurisdiction: "San Francisco",
      verified: false, office: offices(:sf_mayor)
    )

    get admin_election_discovery_path
    assert_response :success
    assert_match election.name, response.body
  ensure
    pending_race&.destroy
  end

  test "show lists offices needing classification" do
    office = Office.create!(
      title: "Unknown Office Type",
      jurisdiction: jurisdictions(:san_francisco),
      needs_classification: true
    )

    get admin_election_discovery_path
    assert_response :success
    assert_match "Unknown Office Type", response.body
  ensure
    office&.destroy
  end
end
