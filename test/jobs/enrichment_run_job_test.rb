require "test_helper"

class EnrichmentRunJobTest < ActiveSupport::TestCase
  setup do
    @election = elections(:november_2024)
    @run = EnrichmentRun.create!(election: @election, status: "pending", total_count: 0)

    # Assign candidacies to the run with pending status
    @candidacies = @election.candidacies.joins(:race).where(races: { verified: true }).includes(:person)
    @candidacies.each do |c|
      c.update_columns(bio: nil, bio_status: "pending", enrichment_run_id: @run.id)
    end
    @run.update_columns(total_count: @candidacies.size)
  end

  # ── Happy path ──

  test "processes pending candidacies and marks run ready_for_review" do
    BallotpediaScraperService.any_instance
      .expects(:enrich_person)
      .at_least_once
      .returns({ status: :enriched, fields: ["bio"] })

    EnrichmentRunJob.perform_now(@run.id)

    @run.reload
    assert_equal "ready_for_review", @run.status
    assert_equal @candidacies.size, @run.generated_count
    assert @run.generation_completed_at.present?

    @candidacies.each do |c|
      assert_equal "generated", c.reload.bio_status
    end
  end

  test "sets run to generating on start" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .returns({ status: :enriched, fields: ["bio"] })

    EnrichmentRunJob.perform_now(@run.id)

    # It should have gone through generating and ended at ready_for_review
    assert @run.reload.generation_started_at.present?
  end

  # ── Failure handling ──

  test "handles Ballotpedia failure gracefully and continues" do
    call_count = 0
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .with do |_person, **_opts|
        call_count += 1
        true
      end
      .returns({ status: :no_ballotpedia })

    EnrichmentRunJob.perform_now(@run.id)

    @run.reload
    # All should be skipped (failed), run should complete
    assert_equal "ready_for_review", @run.status
    assert_equal @candidacies.size, @run.skipped_count
    assert_equal 0, @run.generated_count

    @candidacies.each do |c|
      assert_equal "failed", c.reload.bio_status
    end
  end

  test "handles exception in enrichment and marks candidacy failed" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .raises(StandardError, "Network error")

    EnrichmentRunJob.perform_now(@run.id)

    @run.reload
    assert_equal "ready_for_review", @run.status
    assert_equal @candidacies.size, @run.skipped_count

    @candidacies.each do |c|
      assert_equal "failed", c.reload.bio_status
    end
  end

  test "handles timeout and marks candidacy failed" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .raises(Timeout::Error, "execution expired")

    EnrichmentRunJob.perform_now(@run.id)

    @run.reload
    assert_equal "ready_for_review", @run.status
    assert_equal @candidacies.size, @run.skipped_count
  end

  # ── Quality rejection ──

  test "rejects low quality bios" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .with do |_person, candidacy:, **_opts|
        # Simulate the service writing a short bio
        candidacy.update_columns(bio: "Too short")
        true
      end
      .returns({ status: :enriched, fields: ["bio"] })

    EnrichmentRunJob.perform_now(@run.id)

    # Short bios should be rejected (set to nil) but status still "generated"
    @candidacies.each do |c|
      c.reload
      assert_nil c.bio, "Short bio should be rejected"
    end
  end

  test "rejects AI refusal bios" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .with do |_person, candidacy:, **_opts|
        candidacy.update_columns(bio: "I don't have enough information to write a meaningful biography about this candidate.")
        true
      end
      .returns({ status: :enriched, fields: ["bio"] })

    EnrichmentRunJob.perform_now(@run.id)

    @candidacies.each do |c|
      assert_nil c.reload.bio, "AI refusal bio should be rejected"
    end
  end

  # ── Counter tracking ──

  test "increments generated_count for each successful candidacy" do
    total = @candidacies.size
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .returns({ status: :enriched, fields: ["bio"] })

    EnrichmentRunJob.perform_now(@run.id)

    assert_equal total, @run.reload.generated_count
  end

  test "increments skipped_count for failed candidacies" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .returns({ status: :no_ballotpedia })

    EnrichmentRunJob.perform_now(@run.id)

    assert_equal @candidacies.size, @run.reload.skipped_count
    assert_equal 0, @run.generated_count
  end

  # ── AsyncStatusSafetyNet ──

  test "safety net marks run as failed on unhandled crash" do
    # Simulate a crash that escapes the per-candidacy rescue
    # by making mark_generating! raise after setting status
    @run.mark_generating!
    EnrichmentRun.any_instance
      .stubs(:candidacies)
      .raises(RuntimeError, "total crash")

    assert_raises(RuntimeError) do
      EnrichmentRunJob.perform_now(@run.id)
    end

    assert_equal "failed", @run.reload.status
  end
end
