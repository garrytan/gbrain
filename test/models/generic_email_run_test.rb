require "test_helper"

class GenericEmailRunTest < ActiveSupport::TestCase
  test "new record seeds default blocks (greeting + ai + signature + unsubscribe)" do
    run = GenericEmailRun.new(name: "Test")
    types = run.blocks.map { |b| b["type"] }
    assert_equal %w[greeting ai text unsubscribe], types
    signature = run.blocks.find { |b| b["type"] == "text" }
    assert_equal "signature", signature["style"]
  end

  test "saves with default blocks and audience filter" do
    run = GenericEmailRun.new(name: "Spring announcement", audience_filter: { "membership_status" => ["member"] })
    assert run.valid?, run.errors.full_messages.join("; ")
    assert run.save
  end

  test "validates email_type inclusion" do
    run = GenericEmailRun.new(name: "x", email_type: "bogus")
    assert_not run.valid?
    assert_includes run.errors[:email_type].join, "is not included"
  end

  test "validates blocks via EmailBlockable" do
    # Zero AI blocks is valid (static run — no LLM). Two+ AI blocks is not.
    run = GenericEmailRun.new(name: "x")
    run.blocks = [
      { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "first" },
      { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "second" }
    ]
    assert_not run.valid?
    assert_match(/at most one ai block/, run.errors[:blocks].join)
  end

  test "zero AI blocks is valid (static run)" do
    run = GenericEmailRun.new(name: "x")
    run.blocks = [{ "id" => SecureRandom.uuid, "type" => "text", "content" => "no ai here" }]
    assert run.valid?, run.errors.full_messages.join("; ")
  end

  test "static_run? is true when blocks contain no ai block" do
    run = GenericEmailRun.new(name: "x")
    run.blocks = [{ "id" => SecureRandom.uuid, "type" => "text", "content" => "static" }]
    assert run.static_run?
  end

  test "static_run? is false when blocks contain an ai block" do
    run = GenericEmailRun.new(name: "x")
    run.blocks = [{ "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "go" }]
    assert_not run.static_run?
  end

  test "static_run? handles nil blocks" do
    run = GenericEmailRun.new(name: "x")
    run.blocks = nil
    assert run.static_run?
  end

  test "static_subject length is capped at 200 chars" do
    run = GenericEmailRun.new(name: "x", static_subject: "a" * 201)
    assert_not run.valid?
    assert_match(/too long/, run.errors[:static_subject].join)
  end

  test "static_subject blank is valid (set later via builder)" do
    run = GenericEmailRun.new(name: "x", static_subject: nil)
    assert run.valid?, run.errors.full_messages.join("; ")
  end

  # ─── generation_complete? — terminal state set ──────────────────────────
  #
  # Reproduces the run 49 / 2026-04-28 incident: admin clicked "Approve All"
  # on the partial set while generation was still in flight; the few remaining
  # user_emails failed to generate (DB pool exhaustion); run got stuck in
  # `generating` because the old check counted only %w[generated skipped failed]
  # and missed the 1197 already-approved rows.

  def make_run_with_user_emails(statuses)
    run = GenericEmailRun.create!(
      name: "test run",
      email_type: "initial_invite",
      audience_filter: { "membership_status" => ["member"] },
      total_count: statuses.size
    )
    statuses.each_with_index do |status, idx|
      user = User.create!(
        email_address: "test-#{run.id}-#{idx}@example.com",
        name: "Test #{idx}"
      )
      UserEmail.create!(
        user: user,
        generic_email_run: run,
        status: status,
        email_type: "generic",
        user_context: {},
        post_data: {}
      )
    end
    run
  end

  test "generation_complete? is true when 8 approved + 2 failed (run 49 repro)" do
    run = make_run_with_user_emails(%w[approved] * 8 + %w[failed] * 2)
    assert run.generation_complete?, "expected complete: 8 approved (downstream of generation) + 2 failed (terminal off-ramp) = 10/10 done"
  end

  test "generation_complete? is true for any post-generation status mix" do
    run = make_run_with_user_emails(%w[generated approved sending sent skipped failed cancelled bounced generated approved])
    assert run.generation_complete?, "all 10 user_emails are past or off-ramp from generation"
  end

  test "generation_complete? is false when any user_email is still pending" do
    run = make_run_with_user_emails(%w[approved approved approved approved approved approved approved approved approved pending])
    assert_not run.generation_complete?, "1 still pending — generation not done"
  end

  test "generation_complete? is false when any user_email is still generating" do
    run = make_run_with_user_emails(%w[approved approved approved approved approved approved approved approved approved generating])
    assert_not run.generation_complete?, "1 still in flight — generation not done"
  end

  test "generation_complete? is false for empty run" do
    run = GenericEmailRun.create!(
      name: "empty",
      email_type: "initial_invite",
      audience_filter: { "membership_status" => ["member"] },
      total_count: 0
    )
    assert_not run.generation_complete?, "no recipients → can't be complete"
  end
end
