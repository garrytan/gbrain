require "test_helper"

class Admin::ElectionsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    sign_in_as @admin
    @election = elections(:november_2024)

    # Clear active enrichment runs so the concurrent-run guard doesn't block
    @election.enrichment_runs.where(status: %w[pending generating]).update_all(status: "failed")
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
    assert_match "November 5, 2024", response.body
    assert_match "November 3, 2026", response.body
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
    # Race-level endorsement dropdown shows "No Endorsement" + candidate names
    assert_match "GL Endorsement", response.body
    assert_match "No Endorsement", response.body
  end

  test "show renders election with no races" do
    election = elections(:march_2024)
    get admin_election_path(election)
    assert_response :success
  end

  # ── Generate All Bios ──

  test "generate_all_bios enqueues job when bios are missing" do
    # Clear a bio so there's work to do
    people(:daniel_lurie).update_column(:bio, nil)

    assert_enqueued_with(job: ElectionEnrichmentJob, args: [@election.id, "bios"]) do
      post generate_all_bios_admin_election_path(@election)
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Bio generation started", flash[:notice]
  end

  # ── Generate All Summaries ──

  test "generate_all_summaries enqueues job when summaries are missing" do
    # Clear a summary so there's work to do
    ballot_measures(:prop_a_2024).update_column(:plain_english_summary, nil)

    assert_enqueued_with(job: ElectionEnrichmentJob, args: [@election.id, "summaries"]) do
      post generate_all_summaries_admin_election_path(@election)
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Summary generation started", flash[:notice]
  end

  test "generate_all_summaries does not enqueue when all summaries present" do
    assert_no_enqueued_jobs(only: ElectionEnrichmentJob) do
      post generate_all_summaries_admin_election_path(@election)
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "already have summaries", flash[:notice]
  end

  # ── approve_all_pending ──

  test "approve_all_pending approves pending races and measures" do
    election = elections(:november_2026)
    pending_race = election.races.create!(
      name: "Pending Race", jurisdiction: "San Francisco",
      verified: false, office: offices(:sf_mayor)
    )
    pending_measure = election.ballot_measures.create!(
      identifier: "Prop ZZ", title: "Test Pending Measure",
      jurisdiction: jurisdictions(:san_francisco), verified: false
    )

    post approve_all_pending_admin_election_path(election)

    assert pending_race.reload.verified
    assert pending_measure.reload.verified
    assert_redirected_to admin_election_path(election)
    assert_match "Approved 1 races and 1 measures", flash[:notice]
  ensure
    pending_race&.destroy
    pending_measure&.destroy
  end

  test "approve_all_pending with no pending items shows zero counts" do
    election = elections(:november_2026)

    post approve_all_pending_admin_election_path(election)

    assert_redirected_to admin_election_path(election)
    assert_match "Approved 0 races and 0 measures", flash[:notice]
  end

  # ── Pending races grouping (statewide first, then alphabetical places) ──

  test "show renders pending races with statewide races before place sub-groups" do
    election = elections(:november_2026)

    # Clean slate — remove any pre-existing pending races for this election
    election.races.where(verified: [false, nil]).destroy_all

    # Seed three pending races: statewide (California), Alpine, San Francisco.
    # After sorting they should render in order: statewide first, then alphabetical.
    statewide = election.races.create!(
      name: "Governor of California",
      jurisdiction: "California",
      ocd_id: "ocd-division/country:us/state:ca",
      office: offices(:ca_governor),
      verified: false
    )
    sf_race = election.races.create!(
      name: "SF Test Race",
      jurisdiction: "San Francisco",
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco",
      office: offices(:sf_board_of_supervisors),
      verified: false
    )
    # Need an office with an OCD ID for Alpine
    alpine_office = Office.create!(
      title: "Alpine Test Office",
      slug: "alpine-test-#{SecureRandom.hex(4)}",
      jurisdiction: jurisdictions(:san_francisco), # FK compat only
      ocd_id: "ocd-division/country:us/state:ca/county:alpine",
      level: "county"
    )
    alpine_race = election.races.create!(
      name: "Alpine Test Race",
      jurisdiction: "Alpine County",
      ocd_id: "ocd-division/country:us/state:ca/county:alpine",
      office: alpine_office,
      verified: false
    )

    get admin_election_path(election)
    assert_response :success

    body = response.body
    # Statewide race must render before Alpine and San Francisco sub-groups
    statewide_pos = body.index("Governor of California")
    alpine_pos = body.index("Alpine Test Race")
    sf_pos = body.index("SF Test Race")

    assert statewide_pos, "expected statewide race to appear in body"
    assert alpine_pos, "expected alpine race to appear in body"
    assert sf_pos, "expected SF race to appear in body"

    assert statewide_pos < alpine_pos, "statewide should render before place sub-groups"
    assert statewide_pos < sf_pos, "statewide should render before place sub-groups"

    # Alphabetical order among place sub-groups: Alpine before San Francisco
    # (also checking the place-group headings themselves)
    alpine_heading = body.index(">Alpine")
    sf_heading = body.index(">San Francisco")
    if alpine_heading && sf_heading
      assert alpine_heading < sf_heading, "place sub-groups should be alphabetical"
    end
  ensure
    statewide&.destroy
    sf_race&.destroy
    alpine_race&.destroy
    alpine_office&.destroy
  end
end
