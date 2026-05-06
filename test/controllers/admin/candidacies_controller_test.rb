require "test_helper"

class Admin::CandidaciesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    sign_in_as @admin
    @election = elections(:november_2024)
    @candidacy = candidacies(:farrell_mayor_2024)
  end

  # ── Access control ──

  test "non-admin is redirected" do
    sign_in_as @non_admin
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { role_title: "Test" }
    }
    assert_redirected_to root_path
  end

  # ── Update ──

  test "update changes role_title" do
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { role_title: "Mayor of Anywhere" }
    }
    assert_equal "Mayor of Anywhere", @candidacy.reload.role_title
  end

  test "update changes party" do
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { party: "republican" }
    }
    assert_equal "republican", @candidacy.reload.party
  end

  test "update changes bio" do
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { bio: "New bio text." }
    }
    assert_equal "New bio text.", @candidacy.reload.bio
  end

  test "update with flash notice" do
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { role_title: "Test" }
    }
    assert_equal "Updated.", flash[:notice]
  end

  # ── Generate Bio ──

  test "generate_bio enriches person and returns turbo stream" do
    person = @candidacy.person
    person.update_column(:bio, nil) # Clear fixture bio for test

    BallotpediaScraperService.any_instance.stubs(:enrich_person)
      .with(person, candidacy: @candidacy)
      .returns({ status: :enriched, fields: ["bio", "photo_url"], ballotpedia_url: "https://ballotpedia.org/Test" })

    # Simulate the bio being set by the service
    person.update!(bio: "A great candidate.")

    post generate_bio_admin_election_candidacy_path(@election, @candidacy),
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
  end

  test "generate_bio redirects for non-admin" do
    sign_in_as @non_admin
    post generate_bio_admin_election_candidacy_path(@election, @candidacy)
    assert_redirected_to root_path
  end

  test "generate_bio handles no_ballotpedia result" do
    BallotpediaScraperService.any_instance.stubs(:enrich_person)
      .returns({ status: :no_ballotpedia, message: "No Ballotpedia page found" })

    post generate_bio_admin_election_candidacy_path(@election, @candidacy),
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
  end

  test "generate_bio handles timeout" do
    BallotpediaScraperService.any_instance.stubs(:enrich_person).raises(Timeout::Error)

    post generate_bio_admin_election_candidacy_path(@election, @candidacy)

    assert_redirected_to admin_election_path(@election)
    assert_match(/timed out/, flash[:alert])
  end

  # ── Destroy ──

  test "destroy removes candidacy with HTML response" do
    name = @candidacy.person.name

    assert_difference "Candidacy.count", -1 do
      delete admin_election_candidacy_path(@election, @candidacy)
    end

    assert_redirected_to admin_election_path(@election)
    assert_equal "Removed #{name}.", flash[:notice]
  end

  test "destroy removes candidacy with turbo_stream response" do
    assert_difference "Candidacy.count", -1 do
      delete admin_election_candidacy_path(@election, @candidacy), as: :turbo_stream
    end

    assert_response :success
    assert_equal "text/vnd.turbo-stream.html; charset=utf-8", response.content_type
  end
end
