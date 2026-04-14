require "test_helper"

class EventEmailRunTest < ActiveSupport::TestCase
  # ─── Validations ─────────────────────────────────────────

  test "validates status inclusion" do
    run = event_email_runs(:generating_event_run)
    run.status = "bogus"
    assert_not run.valid?
    assert_includes run.errors[:status], "is not included in the list"
  end

  test "validates email_type inclusion" do
    run = event_email_runs(:generating_event_run)
    run.email_type = "bogus"
    assert_not run.valid?
    assert_includes run.errors[:email_type], "is not included in the list"
  end

  test "accepts all valid statuses" do
    run = event_email_runs(:generating_event_run)
    EventEmailRun::STATUSES.each do |status|
      run.status = status
      assert run.valid?, "Expected #{status} to be valid"
    end
  end

  test "accepts all valid email types" do
    run = event_email_runs(:generating_event_run)
    EventEmailRun::EMAIL_TYPES.each do |type|
      run.email_type = type
      # static_content has additional presence validations on subject + body
      run.static_subject = "Test subject" if type == "static_content"
      run.static_body = "Test body" if type == "static_content"
      assert run.valid?, "Expected #{type} to be valid: #{run.errors.full_messages.join(', ')}"
    end
  end

  # ─── Static Content ─────────────────────────────────────

  test "static_content requires static_subject and static_body" do
    run = event_email_runs(:generating_event_run)
    run.email_type = "static_content"
    run.static_subject = nil
    run.static_body = nil
    refute run.valid?
    assert_includes run.errors[:static_subject], "can't be blank"
    assert_includes run.errors[:static_body], "can't be blank"
  end

  test "static_content? helper" do
    run = event_email_runs(:generating_event_run)
    run.email_type = "static_content"
    assert run.static_content?
    run.email_type = "save_the_date"
    refute run.static_content?
  end

  test "static_content caps subject length at STATIC_SUBJECT_MAX" do
    run = event_email_runs(:generating_event_run)
    run.email_type = "static_content"
    run.static_body = "ok"
    run.static_subject = "x" * (EventEmailRun::STATIC_SUBJECT_MAX + 1)
    refute run.valid?
    assert_includes run.errors[:static_subject].join, "too long"
  end

  test "static_content caps body length at STATIC_BODY_MAX" do
    run = event_email_runs(:generating_event_run)
    run.email_type = "static_content"
    run.static_subject = "ok"
    run.static_body = "x" * (EventEmailRun::STATIC_BODY_MAX + 1)
    refute run.valid?
    assert_includes run.errors[:static_body].join, "too long"
  end

  test "static_content accepts subject and body at the maximum length" do
    run = event_email_runs(:generating_event_run)
    run.email_type = "static_content"
    run.static_subject = "x" * EventEmailRun::STATIC_SUBJECT_MAX
    run.static_body = "x" * EventEmailRun::STATIC_BODY_MAX
    assert run.valid?, "Expected run at maximum lengths to be valid: #{run.errors.full_messages.join(', ')}"
  end

  # ─── Associations ────────────────────────────────────────

  test "belongs to event" do
    run = event_email_runs(:generating_event_run)
    assert_equal events(:launch_party), run.event
  end

  test "has many user_emails" do
    run = event_email_runs(:generating_event_run)
    email = UserEmail.create!(
      event_email_run: run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "pending"
    )
    assert_includes run.user_emails, email
  end

  # ─── Status Transitions ─────────────────────────────────

  test "mark_generating! sets status and generation_started_at" do
    run = EventEmailRun.create!(event: events(:launch_party), email_type: "initial_invite", status: "pending", total_count: 0)
    run.mark_generating!

    assert_equal "generating", run.status
    assert_not_nil run.generation_started_at
  end

  test "mark_ready_for_review! transitions from generating" do
    run = event_email_runs(:generating_event_run)
    run.mark_ready_for_review!

    assert_equal "ready_for_review", run.status
    assert_not_nil run.generation_completed_at
  end

  test "mark_ready_for_review! does not transition from non-generating status" do
    run = event_email_runs(:ready_event_run)
    original_status = run.status
    run.mark_ready_for_review!

    assert_equal original_status, run.status
  end

  test "mark_sent! sets status and sent_at" do
    run = event_email_runs(:ready_event_run)
    run.update!(status: "sending")
    run.mark_sent!

    assert_equal "sent", run.status
    assert_not_nil run.sent_at
  end

  test "mark_failed! sets status and stores error in special_instructions" do
    run = event_email_runs(:generating_event_run)
    run.mark_failed!("Something went wrong")

    assert_equal "failed", run.status
    assert_equal "FAILED: Something went wrong", run.special_instructions
  end

  test "mark_failed! preserves existing special_instructions" do
    run = event_email_runs(:generating_event_run)
    run.update!(special_instructions: "Custom instructions")
    run.mark_failed!("Something went wrong")

    assert_equal "failed", run.status
    assert_equal "Custom instructions", run.special_instructions
  end

  test "mark_failed! without error just sets status" do
    run = event_email_runs(:generating_event_run)
    run.mark_failed!

    assert_equal "failed", run.status
    assert_nil run.special_instructions
  end

  # ─── Progress Tracking ──────────────────────────────────

  test "generation_progress returns percentage" do
    run = event_email_runs(:generating_event_run)
    run.update!(total_count: 10, generated_count: 5, skipped_count: 2)

    assert_equal 70.0, run.generation_progress
  end

  test "generation_progress returns 0 when total is zero" do
    run = event_email_runs(:generating_event_run)
    run.update!(total_count: 0)

    assert_equal 0, run.generation_progress
  end

  test "approval_progress returns percentage" do
    run = event_email_runs(:ready_event_run)
    run.update!(total_count: 10, approved_count: 3)

    assert_equal 30.0, run.approval_progress
  end

  test "approval_progress returns 0 when total is zero" do
    run = event_email_runs(:ready_event_run)
    run.update!(total_count: 0)

    assert_equal 0, run.approval_progress
  end

  test "generation_complete? true when all processed" do
    run = event_email_runs(:generating_event_run)
    run.update!(total_count: 5, generated_count: 3, skipped_count: 2)

    # Create user_emails matching the counter values (generation_complete? recounts from actual statuses)
    user_email_type = "event_#{run.email_type}"
    test_users = [users(:one), users(:two), users(:regular_user), users(:verified_user), users(:admin_user)]
    3.times { |i| run.user_emails.create!(user: test_users[i], status: "generated", email_type: user_email_type) }
    2.times { |i| run.user_emails.create!(user: test_users[i + 3], status: "skipped", email_type: user_email_type) }

    assert run.generation_complete?
  end

  test "generation_complete? false when not all processed" do
    run = event_email_runs(:generating_event_run)
    run.update!(total_count: 5, generated_count: 2, skipped_count: 1)

    assert_not run.generation_complete?
  end

  test "generation_complete? false when total is zero" do
    run = event_email_runs(:generating_event_run)
    run.update!(total_count: 0, generated_count: 0, skipped_count: 0)

    assert_not run.generation_complete?
  end

  # ─── Soft Delete ─────────────────────────────────────────

  test "soft_delete! sets deleted_at" do
    run = event_email_runs(:ready_event_run)
    run.soft_delete!

    assert run.deleted?
    assert_not_nil run.deleted_at
  end

  test "restore! clears deleted_at" do
    run = event_email_runs(:ready_event_run)
    run.soft_delete!
    run.restore!

    assert_not run.deleted?
    assert_nil run.deleted_at
  end

  # ─── Scopes ──────────────────────────────────────────────

  test "not_deleted scope excludes soft-deleted runs" do
    run = event_email_runs(:ready_event_run)
    run.soft_delete!

    assert_not_includes EventEmailRun.not_deleted, run
  end

  test "deleted scope includes only soft-deleted runs" do
    run = event_email_runs(:ready_event_run)
    run.soft_delete!

    assert_includes EventEmailRun.deleted, run
    EventEmailRun.not_deleted.each do |active_run|
      assert_not_includes EventEmailRun.deleted, active_run
    end
  end

  test "recent scope orders by created_at desc" do
    runs = EventEmailRun.recent.to_a
    runs.each_cons(2) do |a, b|
      assert a.created_at >= b.created_at
    end
  end

  test "by_status scope filters correctly" do
    generating_runs = EventEmailRun.by_status("generating")
    generating_runs.each do |run|
      assert_equal "generating", run.status
    end
  end
end
