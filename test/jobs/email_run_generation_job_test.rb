require "test_helper"

class EmailRunGenerationJobTest < ActiveJob::TestCase
  include ActiveJob::TestHelper

  def claimed_run
    run = GenericEmailRun.create!(
      name: "Async fan-out",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"], "exclude_press" => true }
    )
    fake_users = User.where(id: users(:admin_user).id)
    EmailRunRecipientResolver.any_instance.stubs(:users).returns(fake_users)
    # Mirror what the controller does synchronously before enqueueing.
    EmailRunGenerationService.new(run).claim!
    run.reload
  end

  test "fans out: inserts user_emails and enqueues per-recipient generation" do
    run = claimed_run
    assert_equal "generating", run.status
    assert_equal 0, run.user_emails.count, "claim! must not insert recipients"

    assert_enqueued_with(job: GenericEmailGenerationJob) do
      EmailRunGenerationJob.new.perform(run.id)
    end

    run.reload
    assert_equal 1, run.total_count
    assert_equal 1, run.user_emails.where(status: "pending").count
  end

  test "re-entry does not accumulate duplicate recipients" do
    run = claimed_run

    EmailRunGenerationJob.new.perform(run.id)
    first_count = run.reload.user_emails.count
    assert_equal 1, first_count

    # SolidQueue can re-run this job (deploy SIGTERM between commit and ack,
    # watchdog release). Status is still "generating" until the per-recipient
    # jobs finish, so this hits the real re-entry path: fan_out! clears the
    # prior set and re-inserts the same recipients — the run stays consistent
    # (no duplicate rows), which is the idempotency property that matters.
    EmailRunGenerationJob.new.perform(run.id)
    assert_equal first_count, run.reload.user_emails.count
    assert_equal 1, run.reload.total_count
  end

  test "discards (no raise) when the run was deleted before fan-out" do
    assert_nothing_raised do
      perform_enqueued_jobs do
        EmailRunGenerationJob.perform_later(-1)
      end
    end
  end
end
