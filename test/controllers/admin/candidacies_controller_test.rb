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
    assert_equal "Endorsement updated.", flash[:notice]
  end
end
