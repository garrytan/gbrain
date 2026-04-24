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

  test "replaces ai block with a text body block containing generated_body" do
    run = build_run(blocks: [
      { "id" => "g", "type" => "greeting", "role" => "system", "locked" => true },
      { "id" => "a", "type" => "ai", "instructions" => "x" },
      { "id" => "u", "type" => "unsubscribe", "role" => "system", "locked" => true }
    ])
    email = build_email(run, generated_body: "Personalized paragraph.")

    frozen = EmailRunApprovalService.new(email).build_frozen_blocks

    assert_equal 3, frozen.size
    assert_equal "greeting", frozen[0]["type"]
    assert_equal "text",     frozen[1]["type"]
    assert_equal "body",     frozen[1]["style"]
    assert_equal "Personalized paragraph.", frozen[1]["content"]
    assert_equal "unsubscribe", frozen[2]["type"]
  end

  test "prefers final_body (admin edit) over generated_body in snapshot" do
    run = build_run(blocks: [{ "id" => "a", "type" => "ai", "instructions" => "x" }])
    email = build_email(run, generated_body: "LLM draft", final_body: "Admin edit")

    frozen = EmailRunApprovalService.new(email).build_frozen_blocks

    assert_equal "Admin edit", frozen.first["content"]
  end

  test "drops ai block entirely when body is blank (static run)" do
    run = build_run(blocks: [
      { "id" => "a", "type" => "ai", "instructions" => "x" },
      { "id" => "t", "type" => "text", "style" => "signature", "content" => "- Garry" }
    ])
    email = build_email(run, generated_body: "")

    frozen = EmailRunApprovalService.new(email).build_frozen_blocks

    types = frozen.map { |b| b["type"] }
    assert_not_includes types, "ai"
    assert_includes types, "text"
    # Signature content survives
    assert_equal "- Garry", frozen.find { |b| b["type"] == "text" }["content"]
  end

  test "preserves cta with dynamic_url: rsvp unchanged (resolved at send time, not approval)" do
    # The RSVP token expires in 30 days — freezing it at approval would
    # ship dead links for delayed batches. DynamicUrlResolver resolves
    # dynamic_url in the mailer instead. The frozen snapshot keeps
    # dynamic_url as-is.
    run = build_run(
      event: @event,
      blocks: [
        { "id" => "c", "type" => "cta", "style" => "button", "label" => "RSVP Now", "dynamic_url" => "rsvp" }
      ]
    )
    email = build_email(run, generated_body: "body")

    frozen = EmailRunApprovalService.new(email).build_frozen_blocks

    cta = frozen.find { |b| b["type"] == "cta" }
    assert_not_nil cta
    assert_equal "rsvp", cta["dynamic_url"], "dynamic_url must survive approval — resolved at send time"
    assert_nil cta["url"], "url should NOT be set at approval time for dynamic CTAs"
  end

  test "leaves static CTAs (with url) unchanged" do
    run = build_run(blocks: [
      { "id" => "c", "type" => "cta", "style" => "link", "label" => "Apply", "url" => "https://garryslist.org/apply" }
    ])
    email = build_email(run, generated_body: "body")

    frozen = EmailRunApprovalService.new(email).build_frozen_blocks
    cta = frozen.find { |b| b["type"] == "cta" }

    assert_equal "https://garryslist.org/apply", cta["url"]
    assert_nil cta["dynamic_url"]
  end

  test "passes through greeting and unsubscribe blocks unchanged" do
    run = build_run(blocks: [
      { "id" => "g", "type" => "greeting", "role" => "system", "locked" => true },
      { "id" => "t", "type" => "text", "style" => "body", "content" => "body" },
      { "id" => "u", "type" => "unsubscribe", "role" => "system", "locked" => true }
    ])
    email = build_email(run, generated_body: "")

    frozen = EmailRunApprovalService.new(email).build_frozen_blocks

    assert_equal "greeting", frozen.first["type"]
    assert_equal "unsubscribe", frozen.last["type"]
    assert_equal true, frozen.first["locked"]
  end

  test "approve! flips status and persists blocks atomically" do
    run = build_run(blocks: [
      { "id" => "a", "type" => "ai", "instructions" => "x" }
    ])
    email = build_email(run, generated_body: "content")

    assert EmailRunApprovalService.new(email).approve!
    email.reload

    assert_equal "approved", email.status
    assert_not_nil email.approved_at
    assert_not_nil email.blocks
    assert_equal "text", email.blocks.first["type"]
    assert_equal "content", email.blocks.first["content"]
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
end
