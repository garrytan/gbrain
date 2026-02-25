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
      candidacy: { gl_endorsement: "endorsed" }
    }
    assert_redirected_to root_path
  end

  # ── Update ──

  test "update changes gl_endorsement" do
    assert_equal "not_endorsed", @candidacy.gl_endorsement

    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { gl_endorsement: "endorsed" }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "endorsed", @candidacy.reload.gl_endorsement
  end

  test "update changes gl_reasoning" do
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { gl_reasoning: "Strong moderate voice for SF." }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "Strong moderate voice for SF.", @candidacy.reload.gl_reasoning
  end

  test "update changes both endorsement and reasoning" do
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { gl_endorsement: "endorsed", gl_reasoning: "Changed our mind." }
    }
    assert_redirected_to admin_election_path(@election)
    @candidacy.reload
    assert_equal "endorsed", @candidacy.gl_endorsement
    assert_equal "Changed our mind.", @candidacy.gl_reasoning
  end

  test "update sets endorsement to no_position" do
    candidacy = candidacies(:lurie_mayor_2024)
    assert_equal "endorsed", candidacy.gl_endorsement

    patch admin_election_candidacy_path(@election, candidacy), params: {
      candidacy: { gl_endorsement: "no_position" }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "no_position", candidacy.reload.gl_endorsement
  end

  test "update with flash notice" do
    patch admin_election_candidacy_path(@election, @candidacy), params: {
      candidacy: { gl_endorsement: "endorsed" }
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
