require "test_helper"

class EmailRunApprovalServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @event = events(:launch_party)
  end

  def build_run(blocks:, event: nil)
    run = GenericEmailRun.new(
      name: "Test run",
      email_type: "initial_invite",
      status: "generating",
      event: event,
      blocks: blocks
    )
    run.save!(validate: false)
    run
  end

  def build_email(run, generated_body: "", final_body: nil)
    ue = UserEmail.create!(
      user: @user,
      generic_email_run: run,
      email_type: "generic",
      status: "generated",
      generated_subject: "hello",
      generated_body: generated_body,
      final_body: final_body,
      user_context: {},
      post_data: {}
    )
    ue.update!(conversation_id: ue.id)
    ue
  end

  test "approve! flips status and stamps approved_at" do
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])
    email = build_email(run, generated_body: "content")

    assert EmailRunApprovalService.new(email).approve!
    email.reload

    assert_equal "approved", email.status
    assert_not_nil email.approved_at
  end

  test "approve! is idempotent — returns false when already approved" do
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])
    email = build_email(run, generated_body: "content")

    assert EmailRunApprovalService.new(email).approve!
    refute EmailRunApprovalService.new(email.reload).approve!,
      "second approve! on already-approved email should return false"
  end

  test "approve! refuses to transition from skipped or sending" do
    # Race guard: approve must only move generated → approved. A concurrent
    # skip/unapprove/send shouldn't be silently overwritten.
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])

    %w[skipped sending sent failed pending].each do |bad_status|
      email = build_email(run, generated_body: "x")
      email.update_columns(status: bad_status)

      refute EmailRunApprovalService.new(email).approve!,
        "approve! should refuse to transition from #{bad_status}"
      assert_equal bad_status, email.reload.status,
        "status should not change from #{bad_status}"
    end
  end

  test "approve! bumps run.approved_count counter on success" do
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])
    email = build_email(run, generated_body: "content")
    before = run.reload.approved_count

    assert EmailRunApprovalService.new(email).approve!

    assert_equal before + 1, run.reload.approved_count,
      "approve! must bump run.approved_count so the reviewer header reflects per-row approvals"
  end

  test "approve! does NOT bump counter when transition is refused" do
    # Counter must only move when the row actually flipped — otherwise
    # repeated approve! calls on already-approved rows would inflate
    # the counter past the live row count.
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])
    email = build_email(run, generated_body: "content")

    EmailRunApprovalService.new(email).approve!
    after_first = run.reload.approved_count

    refute EmailRunApprovalService.new(email.reload).approve!
    assert_equal after_first, run.reload.approved_count,
      "counter must not move when approve! refuses the transition"
  end

  test "approve! does NOT write user_email.blocks (snapshot was deleted)" do
    # The blocks snapshot at approval time was deleted on 2026-05-11 —
    # it forced per-row writes that produced hand-assembled SQL with
    # a fatal `?`-in-email-body bug. The mailer composes run.blocks +
    # user_email.body at render time instead. This test pins that
    # approve! does not silently re-introduce the snapshot.
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])
    email = build_email(run, generated_body: "content")
    assert_nil email.blocks, "fixture sanity: row starts with nil blocks"

    EmailRunApprovalService.new(email).approve!

    assert_nil email.reload.blocks,
      "approve! must not write user_email.blocks — composition is deferred to send time"
  end

  test "approve! handles ? characters in generated_body without raising" do
    # Regression for the 2026-05-11 incident: previous bulk-SQL paths
    # passed JSON-encoded bodies through sanitize_sql_array, which
    # counted ? characters inside string literals as bind placeholders.
    # The new single-update_all path doesn't assemble SQL strings, so
    # body content is irrelevant to the approval mechanics.
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])
    email = build_email(run, generated_body: "Will you attend? Check https://example.com/x?id=1&ref=y")

    assert_nothing_raised do
      EmailRunApprovalService.new(email).approve!
    end
    assert_equal "approved", email.reload.status
  end
end
