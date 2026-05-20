require "test_helper"

class DigestRunGenerationJobTest < ActiveJob::TestCase
  include ActiveJob::TestHelper

  setup do
    Current.newsroom = newsrooms(:garrys_list)
    users(:verified_user).update_columns(email_frequency: "daily")
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")
  end

  def claimed_run
    # Mirror what the controller does synchronously before enqueueing.
    DigestGenerationService.new.claim!("daily", "manual")
  end

  def newsroom_slug
    newsrooms(:garrys_list).slug
  end

  test "fans out: builds catalog, inserts digest emails, bulk-enqueues per-recipient generation" do
    run = claimed_run
    assert_equal "generating", run.status
    assert_equal 0, run.user_emails.count, "claim! must not insert subscribers"
    assert_equal [], Array(run.post_catalog), "claim! must not build post catalog"

    UserEmailGenerationJob.expects(:perform_later).never
    assert_enqueued_with(job: UserEmailGenerationJob) do
      DigestRunGenerationJob.new.perform(run.id, nil, newsroom_slug)
    end

    run.reload
    assert run.total_count > 0
    assert_equal run.total_count, run.user_emails.where(status: "pending").count
    assert run.post_catalog.is_a?(Array), "fan_out! must have built post_catalog"
  end

  test "limit is honored by the job" do
    run = claimed_run
    DigestRunGenerationJob.new.perform(run.id, 1, newsroom_slug)
    assert_equal 1, run.reload.total_count
  end

  test "re-entry does not double-insert subscribers" do
    run = claimed_run
    DigestRunGenerationJob.new.perform(run.id, nil, newsroom_slug)
    first = run.reload.user_emails.count
    assert first > 0

    # SolidQueue can re-run (deploy SIGTERM, watchdog). Status is still
    # "generating"; the existing-rows guard must make this a no-op.
    DigestRunGenerationJob.new.perform(run.id, nil, newsroom_slug)
    assert_equal first, run.reload.user_emails.count
  end

  test "discards (no raise) when the run was deleted before fan-out" do
    assert_nothing_raised do
      perform_enqueued_jobs do
        DigestRunGenerationJob.perform_later(-1)
      end
    end
  end
end
