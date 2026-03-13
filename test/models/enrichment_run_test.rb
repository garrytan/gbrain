require "test_helper"

class EnrichmentRunTest < ActiveSupport::TestCase
  # ─── Associations ──────────────────────────────────────────

  test "belongs to election" do
    run = enrichment_runs(:generating_run)
    assert_equal elections(:november_2024), run.election
  end

  test "has many candidacies" do
    run = enrichment_runs(:generating_run)
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.update!(enrichment_run: run)
    assert_includes run.candidacies.reload, candidacy
  end

  test "nullifies candidacies on destroy" do
    run = enrichment_runs(:generating_run)
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.update!(enrichment_run: run)
    run.destroy!
    assert_nil candidacy.reload.enrichment_run_id
  end

  # ─── Validations ───────────────────────────────────────────

  test "valid statuses" do
    run = enrichment_runs(:generating_run)
    %w[pending generating ready_for_review failed].each do |status|
      run.status = status
      assert run.valid?, "#{status} should be valid"
    end
  end

  test "invalid status" do
    run = enrichment_runs(:generating_run)
    run.status = "sending"
    refute run.valid?
  end

  # ─── BatchRunLifecycle ─────────────────────────────────────

  test "generation_progress returns percentage" do
    run = enrichment_runs(:generating_run)
    assert_in_delta 33.3, run.generation_progress, 0.1
  end

  test "generation_progress returns 0 when total is 0" do
    run = EnrichmentRun.new(total_count: 0)
    assert_equal 0, run.generation_progress
  end

  test "generation_complete? when generated + skipped >= total" do
    run = enrichment_runs(:ready_run)
    assert run.generation_complete?
  end

  test "generation_complete? false when still generating" do
    run = enrichment_runs(:generating_run)
    refute run.generation_complete?
  end

  test "mark_generating! sets status and timestamp" do
    run = EnrichmentRun.create!(election: elections(:november_2024), status: "pending")
    run.mark_generating!
    assert_equal "generating", run.status
    assert_not_nil run.generation_started_at
  end

  test "mark_ready_for_review! transitions from generating" do
    run = enrichment_runs(:generating_run)
    run.mark_ready_for_review!
    assert_equal "ready_for_review", run.status
    assert_not_nil run.generation_completed_at
  end

  test "mark_ready_for_review! does nothing if not generating" do
    run = enrichment_runs(:ready_run)
    run.mark_ready_for_review!
    assert_equal "ready_for_review", run.status
  end

  test "mark_failed! sets status" do
    run = enrichment_runs(:generating_run)
    run.mark_failed!("something broke")
    assert_equal "failed", run.status
  end
end
