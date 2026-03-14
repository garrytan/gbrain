require "test_helper"

class Admin::EnrichmentRunsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    @election = elections(:november_2024)
    sign_in_as @admin

    # Clear any active enrichment runs so the double-create guard doesn't block
    @election.enrichment_runs.where(status: %w[pending generating]).update_all(status: "failed")

    # Clear bios so candidates are unenriched
    @election.candidacies.joins(:race).where(races: { verified: true }).each do |c|
      c.update_columns(bio: nil, bio_status: nil)
    end
  end

  # ─── Create ────────────────────────────────────────────

  test "create creates run, assigns candidacies, and redirects" do
    assert_enqueued_with(job: EnrichmentRunJob) do
      post admin_election_enrichment_runs_path(@election)
    end

    run = @election.enrichment_runs.last
    assert_not_nil run
    assert_equal "pending", run.status
    assert run.total_count > 0
    assert_redirected_to admin_election_enrichment_run_path(@election, run)

    # Candidacies should be assigned to run with pending status
    run.candidacies.each do |c|
      assert_equal "pending", c.bio_status
      assert_equal run.id, c.enrichment_run_id
    end
  end

  test "create redirects back when no unenriched candidates" do
    @election.candidacies.joins(:race).where(races: { verified: true }).each do |c|
      c.update_columns(bio: "Has a bio", bio_status: nil)
    end

    assert_no_enqueued_jobs(only: EnrichmentRunJob) do
      post admin_election_enrichment_runs_path(@election)
    end

    assert_redirected_to admin_election_path(@election)
    assert_equal "All candidates already have bios.", flash[:notice]
  end

  test "create includes failed candidates from previous runs" do
    # Give a candidate a failed status from a prior run
    candidacy = @election.candidacies.joins(:race).where(races: { verified: true }).first
    candidacy.update_columns(bio: nil, bio_status: "failed")

    post admin_election_enrichment_runs_path(@election)
    run = @election.enrichment_runs.last

    assert_includes run.candidacies.pluck(:id), candidacy.id
  end

  # ─── Show ──────────────────────────────────────────────

  test "show renders successfully" do
    run = @election.enrichment_runs.create!(status: "generating", total_count: 5)
    get admin_election_enrichment_run_path(@election, run)
    assert_response :success
  end

  # ─── Generation Status ─────────────────────────────────

  test "generation_status returns JSON with counters" do
    run = @election.enrichment_runs.create!(
      status: "generating",
      total_count: 10,
      generated_count: 3,
      skipped_count: 1
    )

    get generation_status_admin_election_enrichment_run_path(@election, run), as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "generating", json["status"]
    assert_equal 10, json["total_count"]
    assert_equal 3, json["generated_count"]
    assert_equal 1, json["skipped_count"]
    assert_in_delta 40.0, json["progress"], 0.1
    assert_equal false, json["complete"]
  end

  test "generation_status returns complete when done" do
    run = @election.enrichment_runs.create!(
      status: "ready_for_review",
      total_count: 5,
      generated_count: 4,
      skipped_count: 1
    )

    get generation_status_admin_election_enrichment_run_path(@election, run), as: :json
    json = JSON.parse(response.body)
    assert_equal true, json["complete"]
  end

  # ─── Approve All ───────────────────────────────────────

  test "approve_all approves all generated candidacies" do
    run = @election.enrichment_runs.create!(status: "ready_for_review", total_count: 3)
    candidacies = @election.candidacies.joins(:race).where(races: { verified: true }).limit(3)
    candidacies.each do |c|
      c.update_columns(enrichment_run_id: run.id, bio_status: "generated", bio: "A bio")
    end

    post approve_all_admin_election_enrichment_run_path(@election, run), as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal candidacies.size, json["approved"]

    candidacies.each do |c|
      assert_equal "approved", c.reload.bio_status
    end
  end

  test "approve_all skips already-approved and failed candidacies" do
    run = @election.enrichment_runs.create!(status: "ready_for_review", total_count: 3, approved_count: 1)
    c1, c2, c3 = @election.candidacies.joins(:race).where(races: { verified: true }).limit(3).to_a
    c1.update_columns(enrichment_run_id: run.id, bio_status: "approved", bio: "Bio 1")
    c2.update_columns(enrichment_run_id: run.id, bio_status: "generated", bio: "Bio 2")
    c3.update_columns(enrichment_run_id: run.id, bio_status: "failed")

    post approve_all_admin_election_enrichment_run_path(@election, run), as: :json
    json = JSON.parse(response.body)

    assert_equal 1, json["approved"]  # Only c2
    assert_equal "approved", c1.reload.bio_status
    assert_equal "approved", c2.reload.bio_status
    assert_equal "failed", c3.reload.bio_status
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
