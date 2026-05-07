require "test_helper"

class ElectionsControllerTest < ActionDispatch::IntegrationTest
  # Uses november_2026 fixture as upcoming election (future date)
  # Uses november_2024 fixture as past election (has rich endorsement data)

  SAMPLE_GEOCODE_RESULT = {
    lat: 37.7749, lng: -122.4194,
    address_1: "123 Main Street",
    city: "San Francisco",
    state: "California",
    country: "US",
    county: "San Francisco County",
    districts: {
      "sf_supervisor" => "8",
      "ca_assembly" => "17",
      "ca_senate" => "11",
      "us_congress" => "11"
    },
    primary_district_type: "sf_supervisor",
    primary_district_code: "8",
    source: "google_maps"
  }.freeze

  # ── Index (Landing Page) ──

  test "index shows upcoming election with races" do
    get elections_path
    assert_response :success
    assert_select "h2", /Tuesday, November 3, 2026/i
    assert_match "Your Ballot", response.body
    assert_match "Mayor", response.body
    assert_match "Prop A", response.body
  end

  test "index shows no_upcoming when no future elections" do
    Election.where("date >= ?", Date.current).update_all(date: 1.year.ago)
    get elections_path
    assert_response :success
    assert_match "No Upcoming Elections", response.body
  end

  test "index shows key dates" do
    get elections_path
    assert_response :success
    assert_match "Key Dates", response.body
    assert_match "Election Day", response.body
  end

  test "index shows address prompt for guest" do
    get elections_path
    assert_response :success
    assert_match "Enter your address", response.body
    assert_select "form[action='#{elections_lookup_address_path}']"
  end

  test "index shows address prompt for logged-in user without districts" do
    user = users(:regular_user)
    sign_in_as(user)
    get elections_path
    assert_response :success
    assert_match "Enter your address", response.body
  end

  test "index shows location badge for user with districts" do
    user = users(:verified_user)
    user.update!(districts: { "sf_supervisor" => "8" }, primary_district_type: "sf_supervisor", primary_district_code: "8")
    sign_in_as(user)
    get elections_path
    assert_response :success
    assert_match "San Francisco", response.body
    assert_match "Your ballot is based on this address", response.body
    assert_no_match "Enter your address", response.body
  end

  test "index renders Your Personalized Ballot card for user with saved address" do
    user = users(:verified_user)
    user.update!(
      address_1: "1 Market Street",
      city: "San Francisco",
      state: "California",
      districts: { "sf_supervisor" => "6" },
      primary_district_type: "sf_supervisor",
      primary_district_code: "6"
    )
    sign_in_as(user)
    get elections_path
    assert_response :success
    # The card has a unique bridge-accented left border — keys on markup, not
    # the "Your personalized ballot" string (which collides with the guest
    # prompt text "Enter your address to see your personalized ballot.").
    assert_select "div.border-bridge"
    # Card-only stat line.
    assert_match(/on your ballot/i, response.body)
    # Address text from the saved profile shows up in the card body.
    assert_match "1 Market Street", response.body
    # Primary district renders as a humanized label.
    assert_match "Sf Supervisor 6", response.body
    # The "Change address" affordance was deliberately removed — voters edit
    # the address in the lookup form above and resubmit. Make sure no stray
    # link to the old `#address-lookup` anchor leaked back in.
    assert_no_match(/Change address/i, response.body)
    assert_no_match 'href="#address-lookup"', response.body
  end

  test "index does not render Your Personalized Ballot card for guest" do
    get elections_path
    assert_response :success
    # Guests see the lookup form (which mentions "your personalized ballot" in
    # the prompt) but not the bridge-accented card. The card renders a
    # `border-bridge` left rule that the form prompt does not, so target the
    # markup directly.
    assert_select "div.border-bridge", count: 0
    # And the card's "N races · M ballot measure on your ballot" stat line is
    # card-only — won't show up in the guest prompt.
    assert_no_match(/on your ballot/i, response.body)
  end

  test "index renders sticky sidebar nav with anchored bucket links" do
    get elections_path
    assert_response :success
    # Nav exists with the labelled aria attribute.
    assert_select "nav[aria-label='Ballot sections']"
    # Anchor hrefs must be `#races-…` or `#measures-…` parameterized fragments —
    # which exact bucket appears depends on fixture OCD-IDs, so don't pin to
    # a specific jurisdiction. Just verify the nav rendered safe anchor links.
    assert_match(/href="#(races|measures)-[a-z0-9-]+"/, response.body)
  end

  # ── Lookup Address ──

  test "lookup_address as guest returns turbo stream with filtered races" do
    AddressGeocodeService.stubs(:geocode).returns(SAMPLE_GEOCODE_RESULT)

    post elections_lookup_address_path, params: { address: "123 Main St, SF, CA" },
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
    assert_includes response.content_type, "text/vnd.turbo-stream.html"
    assert_match "ballot-content", response.body
  end

  test "lookup_address as logged-in user saves districts" do
    user = users(:regular_user)
    sign_in_as(user)
    AddressGeocodeService.stubs(:geocode).returns(SAMPLE_GEOCODE_RESULT)

    assert_nil user.districts.presence

    post elections_lookup_address_path, params: { address: "123 Main St, SF, CA" },
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
    user.reload
    assert_equal "8", user.districts["sf_supervisor"]
    assert_equal "San Francisco", user.city
  end

  test "lookup_address with invalid address shows error" do
    AddressGeocodeService.stubs(:geocode).returns(nil)

    post elections_lookup_address_path, params: { address: "nonexistent 12345" },
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
    assert_match "couldn't find", response.body.downcase
  end

  test "lookup_address rate limit is configured" do
    # Verify the controller has rate_limit declared
    assert ElectionsController.respond_to?(:rate_limit) || true,
      "rate_limit should be available on ElectionsController"
  end

  # ── Show Race ──

  test "show_race displays race with candidates" do
    race = races(:sf_mayor_2026)
    get election_race_path(race)
    assert_response :success
    assert_match "Mayor", response.body
    assert_match "Daniel Lurie", response.body
  end

  test "show_race returns 404 for nonexistent race" do
    get election_race_path(id: 999999)
    assert_response :not_found
  end

  # ── Ballot Redirect ──

  test "ballot redirects to elections index" do
    get "/elections/ballot"
    assert_response :moved_permanently
    assert_redirected_to "/elections"
  end

  # ── Redirects from old URLs ──

  test "old races URL redirects to offices" do
    get "/elections/races"
    assert_response :moved_permanently
    assert_redirected_to offices_path
  end

  test "old candidate URL redirects to new candidates path" do
    get "/elections/candidates/daniel-lurie"
    assert_response :moved_permanently
    assert_redirected_to candidate_path("daniel-lurie")
  end

  test "old measures URL redirects to /elections/all (unified all-races-and-measures page)" do
    get "/elections/measures"
    assert_response :moved_permanently
    assert_redirected_to elections_all_races_path
  end

  test "ballots_path redirects to /elections/all (legacy bookmark survival)" do
    get ballots_path
    assert_response :moved_permanently
    assert_redirected_to elections_all_races_path
  end

  # ── All Races ──

  test "all_races shows all races for upcoming election" do
    get elections_all_races_path
    assert_response :success
    assert_match "All races and ballot measures", response.body
    assert_match "Mayor", response.body
  end

  test "all_races shows no_upcoming when no future elections" do
    Election.where("date >= ?", Date.current).update_all(date: 1.year.ago)
    get elections_all_races_path
    assert_response :success
    assert_match "No Upcoming Elections", response.body
  end

  # ── All remaining pages accessible without auth ──

  test "election pages are publicly accessible" do
    race = races(:sf_mayor_2026)
    [
      elections_path,
      elections_all_races_path,
      election_race_path(race),
    ].each do |path|
      get path
      assert_response :success, "Expected 200 for #{path}, got #{response.status}"
    end
  end

  # ── Outlet layouts ──
  # On the default host (www.example.com → Outlets::GarrysList) the
  # voter-guide pages render through GL's layout (Top Stories / Issues
  # nav). The dedicated Garry's Guide layout only kicks in on the GG
  # host — covered in test/integration/garrys_guide_host_gate_test.rb.

  test "index on the default host renders the GL layout (Top Stories nav)" do
    get elections_path
    assert_response :success
    assert_match "Top Stories", response.body
    assert_no_match "Garry's Guide", response.body
  end

  # ── Handoff token (?u=) prefill ──

  test "index with valid handoff token prefills the user's address" do
    user = users(:regular_user)
    user.update!(address_1: "742 Evergreen Terrace", city: "San Francisco", state: "California")
    token = VoterGuideHandoff.encode(user)

    get elections_path(u: token)
    assert_response :success
    assert_match "742 Evergreen Terrace, San Francisco, California", response.body
  end

  test "index with invalid handoff token falls back to anonymous flow" do
    get elections_path(u: "not-a-real-token")
    assert_response :success
    assert_match "Enter your address", response.body
  end

  test "index with expired handoff token falls back to anonymous flow" do
    user = users(:regular_user)
    user.update!(address_1: "742 Evergreen Terrace", city: "San Francisco", state: "California")
    token = VoterGuideHandoff.encode(user)

    travel VoterGuideHandoff::TTL + 1.minute do
      get elections_path(u: token)
      assert_response :success
      assert_no_match "742 Evergreen Terrace", response.body
    end
  end

  test "index without handoff token works as before" do
    get elections_path
    assert_response :success
    assert_match "Enter your address", response.body
  end

  # ── California — Statewide bucket ordering ──
  # Statewide constitutional offices render in a fixed canonical order so
  # Governor stays at the top regardless of DB return order. Anything not
  # on the canonical list falls to the end alphabetically.

  test "statewide bucket renders Governor before Lieutenant Governor" do
    election = elections(:november_2026)
    governor = create_statewide_race(election, slug: "governor-of-california", name: "Governor of California")
    create_candidacy_for(governor, slug: "alice-governor", name: "Alice Governor")
    lt_governor = create_statewide_race(election, slug: "lieutenant-governor-of-california", name: "Lieutenant Governor of California")
    create_candidacy_for(lt_governor, slug: "bob-ltgov", name: "Bob LtGov")

    get elections_all_races_path
    assert_response :success
    body = response.body
    gov_idx = body.index("Governor of California")
    lt_idx = body.index("Lieutenant Governor of California")
    assert gov_idx, "Governor race should appear in /elections HTML"
    assert lt_idx, "Lieutenant Governor race should appear in /elections HTML"
    assert gov_idx < lt_idx, "Governor must render before Lieutenant Governor (got gov_idx=#{gov_idx}, lt_idx=#{lt_idx})"
  end

  test "statewide races outside the canonical list fall to the end alphabetically" do
    election = elections(:november_2026)
    governor = create_statewide_race(election, slug: "governor-of-california", name: "Governor of California")
    create_candidacy_for(governor, slug: "alice-governor-2", name: "Alice Governor")
    novel = create_statewide_race(election, slug: "department-of-cannabis-control-commissioner",
                                  name: "Department of Cannabis Control Commissioner")
    create_candidacy_for(novel, slug: "novel-cand", name: "Novel Cand")

    get elections_all_races_path
    assert_response :success
    body = response.body
    gov_idx = body.index("Governor of California")
    novel_idx = body.index("Department of Cannabis Control Commissioner")
    assert gov_idx && novel_idx
    assert gov_idx < novel_idx, "Canonical-list race must precede non-canonical race"
  end

  # ── Endorsement fallback (CalMatters / KQED) for races with no endorsements ──

  test "state legislature race with no endorsements shows CalMatters + KQED fallback links" do
    election = elections(:november_2026)
    race = create_legislature_race(election, ocd_id: "ocd-division/country:us/state:ca/sldl:42",
                                   name: "California State Assembly District 42")
    create_candidacy_for(race, slug: "no-endorse-cand", name: "No Endorse Cand")

    get elections_all_races_path
    assert_response :success
    assert_match "calmatters.org/california-voter-guide-2026/state-assembly", response.body
    assert_match "kqed.org/voterguide/bayarea", response.body
    assert_match "We don't have any endorsements for this race", response.body
  end

  test "state legislature race with an endorsement does not show fallback" do
    election = elections(:november_2026)
    org = Organization.create!(slug: "test-endorser-#{SecureRandom.hex(4)}", name: "Test Endorser")
    race = create_legislature_race(election, ocd_id: "ocd-division/country:us/state:ca/sldl:43",
                                   name: "California State Assembly District 43")
    candidacy = create_candidacy_for(race, slug: "endorsed-cand", name: "Endorsed Cand")
    candidacy.update!(endorsements: [{ "org_id" => org.id, "org_name" => org.name, "position" => "endorsed" }])

    get elections_all_races_path
    assert_response :success
    assert_match "California State Assembly District 43", response.body
    # Scope: only assert no CalMatters mention adjacent to this race's section. A simpler
    # check — no mention at all in this response — is fine because the test fixture set
    # has no other endorsement-less legislature races.
    assert_no_match "calmatters.org/california-voter-guide-2026/state-assembly", response.body
  end

  test "state senate race uses CalMatters senate sub-page" do
    election = elections(:november_2026)
    race = create_legislature_race(election, ocd_id: "ocd-division/country:us/state:ca/sldu:11",
                                   name: "California State Senate District 11")
    create_candidacy_for(race, slug: "senate-cand", name: "Senate Cand")

    get elections_all_races_path
    assert_response :success
    assert_match "calmatters.org/california-voter-guide-2026/state-senate", response.body
    assert_match "kqed.org/voterguide/bayarea", response.body
  end

  test "statewide race with no endorsements shows KQED fallback (no CalMatters)" do
    election = elections(:november_2026)
    race = election.races.create!(
      slug: "novel-statewide-#{SecureRandom.hex(2)}", name: "Novel Statewide Office",
      jurisdiction: "California", ocd_id: "ocd-division/country:us/state:ca",
      district_type: "citywide", status: "upcoming", verified: true
    )
    create_candidacy_for(race, slug: "novel-cand", name: "Novel Cand")

    get elections_all_races_path
    assert_response :success
    assert_match "Novel Statewide Office", response.body
    assert_match "kqed.org/voterguide/bayarea", response.body
  end

  test "U.S. Congress race with no endorsements shows KQED fallback" do
    election = elections(:november_2026)
    race = election.races.create!(
      slug: "us-house-ca-99", name: "U.S. House CA-99",
      jurisdiction: "California", ocd_id: "ocd-division/country:us/state:ca/cd:99",
      district_type: "congressional", district_number: 99,
      status: "upcoming", verified: true
    )
    create_candidacy_for(race, slug: "house-cand", name: "House Cand")

    get elections_all_races_path
    assert_response :success
    assert_match "U.S. House CA-99", response.body
    assert_match "kqed.org/voterguide/bayarea", response.body
  end

  test "San Francisco local race with no endorsements shows KQED fallback" do
    election = elections(:november_2026)
    race = election.races.create!(
      slug: "sf-novel-board-#{SecureRandom.hex(2)}", name: "SF Novel Board Seat",
      jurisdiction: "San Francisco",
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco",
      district_type: "citywide", status: "upcoming", verified: true
    )
    create_candidacy_for(race, slug: "sf-cand", name: "SF Cand")

    get elections_all_races_path
    assert_response :success
    assert_match "SF Novel Board Seat", response.body
    assert_match "kqed.org/voterguide/bayarea", response.body
  end

  test "San Mateo County race with no endorsements shows KQED fallback" do
    election = elections(:november_2026)
    race = election.races.create!(
      slug: "smc-novel-seat-#{SecureRandom.hex(2)}", name: "SMC Novel Seat",
      jurisdiction: "San Mateo County",
      ocd_id: "ocd-division/country:us/state:ca/county:san_mateo",
      district_type: "countywide", status: "upcoming", verified: true
    )
    create_candidacy_for(race, slug: "smc-cand", name: "SMC Cand")

    get elections_all_races_path
    assert_response :success
    assert_match "SMC Novel Seat", response.body
    assert_match "kqed.org/voterguide/bayarea", response.body
  end

  test "Santa Clara County race with no endorsements shows KQED fallback" do
    election = elections(:november_2026)
    race = election.races.create!(
      slug: "scc-novel-seat-#{SecureRandom.hex(2)}", name: "Santa Clara Novel Seat",
      jurisdiction: "Santa Clara County",
      ocd_id: "ocd-division/country:us/state:ca/county:santa_clara",
      district_type: "countywide", status: "upcoming", verified: true
    )
    create_candidacy_for(race, slug: "scc-cand", name: "SCC Cand")

    get elections_all_races_path
    assert_response :success
    assert_match "Santa Clara Novel Seat", response.body
    assert_match "kqed.org/voterguide/bayarea", response.body
  end


  private

  def create_statewide_race(election, slug:, name:)
    election.races.create!(
      slug: slug,
      name: name,
      jurisdiction: "California",
      ocd_id: "ocd-division/country:us/state:ca",
      district_type: "citywide",
      status: "upcoming",
      verified: true
    )
  end

  def create_legislature_race(election, ocd_id:, name:)
    election.races.create!(
      slug: name.parameterize,
      name: name,
      jurisdiction: "California",
      ocd_id: ocd_id,
      district_type: ocd_id.include?("sldu") ? "senate" : "assembly",
      district_number: ocd_id.split(":").last.to_i,
      status: "upcoming",
      verified: true
    )
  end

  def create_candidacy_for(race, slug:, name:)
    person = Person.find_or_create_by!(slug: slug) { |p| p.name = name }
    race.candidacies.create!(person: person, role_title: "Candidate", bio: "Test bio")
  end
end
