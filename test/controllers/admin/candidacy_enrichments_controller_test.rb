require "test_helper"

class Admin::CandidacyEnrichmentsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @election = elections(:november_2024)
    sign_in_as @admin

    @run = @election.enrichment_runs.create!(status: "ready_for_review", total_count: 3)
    @candidacy = candidacies(:lurie_mayor_2024)
    @candidacy.update_columns(
      enrichment_run_id: @run.id,
      bio_status: "generated",
      bio: "Daniel Lurie is a civic leader who founded Tipping Point Community."
    )
  end

  # ─── Index ─────────────────────────────────────────────

  test "index returns candidacies in the run" do
    get admin_election_enrichment_run_candidacy_enrichments_path(@election, @run), as: :json
    assert_response :success

    json = JSON.parse(response.body)
    ids = json.map { |c| c["id"] }
    assert_includes ids, @candidacy.id
    assert json.first.key?("person_name")
    assert json.first.key?("bio_status")
  end

  # ─── Show ──────────────────────────────────────────────

  test "show returns candidacy detail with source data" do
    @candidacy.update_columns(
      vote_smart_data: { "ratings" => [{ "sig_id" => 1 }] }.to_json,
      ballotpedia_url: "https://ballotpedia.org/Daniel_Lurie"
    )

    get admin_election_enrichment_run_candidacy_enrichment_path(@election, @run, @candidacy), as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal @candidacy.id, json["id"]
    assert_equal "Daniel Lurie", json["person_name"]
    assert_includes json["bio"], "Tipping Point"
    assert_equal "generated", json["bio_status"]
    assert_equal "https://ballotpedia.org/Daniel_Lurie", json["ballotpedia_url"]
  end

  # ─── Update ────────────────────────────────────────────

  test "update saves edited bio" do
    patch admin_election_enrichment_run_candidacy_enrichment_path(@election, @run, @candidacy),
      params: { bio: "Edited bio text." },
      as: :json

    assert_response :success
    assert_equal "Edited bio text.", @candidacy.reload.bio
  end

  # ─── Approve ───────────────────────────────────────────

  test "approve sets bio_status to approved and increments counter" do
    post approve_admin_election_enrichment_run_candidacy_enrichment_path(@election, @run, @candidacy),
      as: :json

    assert_response :success
    assert_equal "approved", @candidacy.reload.bio_status

    json = JSON.parse(response.body)
    assert_equal "approved", json["bio_status"]

    assert_equal 1, @run.reload.approved_count
  end

  test "approve does not double-increment counter" do
    @candidacy.update_columns(bio_status: "approved")
    @run.update_columns(approved_count: 1)

    post approve_admin_election_enrichment_run_candidacy_enrichment_path(@election, @run, @candidacy),
      as: :json

    assert_equal 1, @run.reload.approved_count
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.session] = Current.session.id
      cookies[CookieNames.session.to_s] = cookie_jar[CookieNames.session]
      if user.admin?
        cookie_jar.signed[CookieNames.admin] = user.id
        cookies[CookieNames.admin.to_s] = cookie_jar[CookieNames.admin]
      end
    end
  end
end
