require "test_helper"

class Admin::BallotMeasuresControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    sign_in_as @admin
    @election = elections(:november_2024)
    @measure = ballot_measures(:prop_d_2024)
  end

  # ── Access control ──

  test "non-admin is redirected" do
    sign_in_as @non_admin
    patch admin_election_ballot_measure_path(@election, @measure), params: {
      ballot_measure: { gl_position: "yes" }
    }
    assert_redirected_to root_path
  end

  # ── Update ──

  test "update changes gl_position to yes" do
    assert_equal "no_position", @measure.gl_position

    patch admin_election_ballot_measure_path(@election, @measure), params: {
      ballot_measure: { gl_position: "yes" }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "yes", @measure.reload.gl_position
  end

  test "update changes gl_position to no" do
    patch admin_election_ballot_measure_path(@election, @measure), params: {
      ballot_measure: { gl_position: "no" }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "no", @measure.reload.gl_position
  end

  test "update changes gl_reasoning" do
    patch admin_election_ballot_measure_path(@election, @measure), params: {
      ballot_measure: { gl_reasoning: "This measure needs more study." }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "This measure needs more study.", @measure.reload.gl_reasoning
  end

  test "update changes both position and reasoning" do
    patch admin_election_ballot_measure_path(@election, @measure), params: {
      ballot_measure: { gl_position: "yes", gl_reasoning: "After review, we support this." }
    }
    assert_redirected_to admin_election_path(@election)
    @measure.reload
    assert_equal "yes", @measure.gl_position
    assert_equal "After review, we support this.", @measure.gl_reasoning
  end

  test "update sets position back to no_position" do
    measure = ballot_measures(:prop_a_2024)
    assert_equal "yes", measure.gl_position

    patch admin_election_ballot_measure_path(@election, measure), params: {
      ballot_measure: { gl_position: "no_position" }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "no_position", measure.reload.gl_position
  end

  test "update with flash notice" do
    patch admin_election_ballot_measure_path(@election, @measure), params: {
      ballot_measure: { gl_position: "yes" }
    }
    assert_equal "Position updated.", flash[:notice]
  end

  test "update saves plain_english_summary" do
    patch admin_election_ballot_measure_path(@election, @measure), params: {
      ballot_measure: { plain_english_summary: "This measure simplifies city government." }
    }
    assert_redirected_to admin_election_path(@election)
    assert_equal "This measure simplifies city government.", @measure.reload.plain_english_summary
  end

  # ── Generate Summary ──

  test "generate_summary returns turbo stream with enriched result" do
    @measure.update_columns(plain_english_summary: nil)

    BallotpediaScraperService.any_instance.stubs(:enrich_measure).returns({ status: :enriched, summary: "A test summary." })

    post generate_summary_admin_election_ballot_measure_path(@election, @measure), as: :turbo_stream
    assert_response :success
    assert_equal "text/vnd.turbo-stream.html; charset=utf-8", response.content_type
  end

  test "generate_summary handles errors inline" do
    @measure.update_columns(plain_english_summary: nil)

    BallotpediaScraperService.any_instance.stubs(:enrich_measure).returns({ status: :error, message: "Search failed" })

    post generate_summary_admin_election_ballot_measure_path(@election, @measure), as: :turbo_stream
    assert_response :success
    assert_equal "text/vnd.turbo-stream.html; charset=utf-8", response.content_type
  end

  # ── Create ──

  test "create with valid params creates measure and redirects" do
    assert_difference "BallotMeasure.count", 1 do
      post admin_election_ballot_measures_path(@election), params: {
        ballot_measure: {
          identifier: "Prop Z",
          title: "New Test Measure",
          status: "on_ballot"
        }
      }
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Created ballot measure", flash[:notice]
  end

  test "create with missing title redirects with error" do
    assert_no_difference "BallotMeasure.count" do
      post admin_election_ballot_measures_path(@election), params: {
        ballot_measure: {
          identifier: "Prop Z",
          title: ""
        }
      }
    end

    assert_redirected_to admin_election_path(@election)
    assert flash[:alert].present?
  end

  # ── Destroy ──

  test "destroy removes measure with HTML response" do
    assert_difference "BallotMeasure.count", -1 do
      delete admin_election_ballot_measure_path(@election, @measure)
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Deleted", flash[:notice]
  end

  test "destroy removes measure with turbo_stream response" do
    assert_difference "BallotMeasure.count", -1 do
      delete admin_election_ballot_measure_path(@election, @measure), as: :turbo_stream
    end

    assert_response :success
    assert_equal "text/vnd.turbo-stream.html; charset=utf-8", response.content_type
  end
end
