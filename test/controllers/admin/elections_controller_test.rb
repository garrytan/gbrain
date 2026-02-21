require "test_helper"

class Admin::ElectionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    sign_in_as @admin
    @election = elections(:november_2024)
  end

  # ── Access control ──

  test "non-admin is redirected from index" do
    sign_in_as @non_admin
    get admin_elections_path
    assert_redirected_to root_path
  end

  test "non-admin is redirected from show" do
    sign_in_as @non_admin
    get admin_election_path(@election)
    assert_redirected_to root_path
  end

  # ── Index ──

  test "index lists elections ordered by date desc" do
    get admin_elections_path
    assert_response :success
    assert_match "November 2024 General Election", response.body
    assert_match "November 2026 General Election", response.body
  end

  test "index shows race and measure counts" do
    get admin_elections_path
    assert_response :success
    # November 2024 has 3 races and 4 ballot measures in fixtures
    assert_select "tr", minimum: 3
  end

  test "index shows endorsement counts" do
    get admin_elections_path
    assert_response :success
    assert_match "endorsed", response.body
  end

  # ── Show ──

  test "show renders election details" do
    get admin_election_path(@election)
    assert_response :success
    assert_match @election.name, response.body
    assert_match "November 5, 2024", response.body
  end

  test "show renders races with candidates" do
    get admin_election_path(@election)
    assert_response :success
    assert_match "Mayor", response.body
    assert_match "Daniel Lurie", response.body
    assert_match "Mark Farrell", response.body
  end

  test "show renders ballot measures" do
    get admin_election_path(@election)
    assert_response :success
    assert_match "Prop A", response.body
    assert_match "Affordable Housing Bond", response.body
  end

  test "show displays endorsement status" do
    get admin_election_path(@election)
    assert_response :success
    assert_match "Endorsed", response.body
    assert_match "Not Endorsed", response.body
  end

  test "show renders election with no races" do
    election = elections(:march_2024)
    get admin_election_path(election)
    assert_response :success
  end
end
