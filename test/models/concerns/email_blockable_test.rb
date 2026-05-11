require "test_helper"

class EmailBlockableTest < ActiveSupport::TestCase
  # Use GenericEmailRun as the test subject — it includes EmailBlockable.
  setup do
    @run = GenericEmailRun.create!(
      name: "Block test",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"] }
    )
  end

  def ai_block(extra = {})
    { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "Write something." }.merge(extra)
  end

  def text_block(extra = {})
    { "id" => SecureRandom.uuid, "type" => "text", "content" => "hello" }.merge(extra)
  end

  test "zero ai blocks in a non-empty list is valid (static run)" do
    # Allowed: admin deleted the AI block to send a fully static email.
    # Writer services short-circuit the LLM, renderer emits greeting + blocks.
    @run.blocks = [text_block]
    assert @run.valid?, @run.errors.full_messages.join("; ")
  end

  test "exactly one ai block is valid" do
    @run.blocks = [ai_block, text_block]
    assert @run.valid?, @run.errors.full_messages.join("; ")
  end

  test "two ai blocks is invalid" do
    # Still bad — the renderer wouldn't know which block to substitute ai_body into.
    @run.blocks = [ai_block, ai_block]
    assert_not @run.valid?
    assert_match(/at most one ai block/, @run.errors[:blocks].join)
  end

  test "text block missing content is invalid" do
    @run.blocks = [ai_block, { "id" => SecureRandom.uuid, "type" => "text" }]
    assert_not @run.valid?
    assert_match(/missing content/, @run.errors[:blocks].join)
  end

  test "image block requires blob_id or image_url" do
    @run.blocks = [ai_block, { "id" => SecureRandom.uuid, "type" => "image" }]
    assert_not @run.valid?
    assert_match(/blob_id or image_url/, @run.errors[:blocks].join)
  end

  test "image block with image_url is valid" do
    @run.blocks = [ai_block, { "id" => SecureRandom.uuid, "type" => "image", "image_url" => "https://example.com/x.png" }]
    assert @run.valid?, @run.errors.full_messages.join("; ")
  end

  test "cta block missing url and dynamic_url is invalid" do
    @run.blocks = [ai_block, { "id" => SecureRandom.uuid, "type" => "cta", "label" => "Tickets" }]
    assert_not @run.valid?
    assert_match(/missing url or dynamic_url/, @run.errors[:blocks].join)
  end

  test "cta with both url and dynamic_url is invalid" do
    @run.blocks = [ai_block, {
      "id" => SecureRandom.uuid, "type" => "cta", "label" => "RSVP",
      "url" => "https://example.com/rsvp", "dynamic_url" => "rsvp"
    }]
    assert_not @run.valid?
    assert_match(/cannot have both/, @run.errors[:blocks].join)
  end

  test "cta with dynamic_url: rsvp is valid" do
    @run.blocks = [ai_block, {
      "id" => SecureRandom.uuid, "type" => "cta", "label" => "RSVP", "dynamic_url" => "rsvp"
    }]
    assert @run.valid?, @run.errors.full_messages.join("; ")
  end

  test "cta with unknown dynamic_url is invalid" do
    @run.blocks = [ai_block, {
      "id" => SecureRandom.uuid, "type" => "cta", "label" => "Foo", "dynamic_url" => "bogus"
    }]
    assert_not @run.valid?
    assert_match(/invalid dynamic_url/, @run.errors[:blocks].join)
  end

  test "two greeting blocks is invalid" do
    @run.blocks = [
      { "id" => "g1", "type" => "greeting", "role" => "system", "locked" => true },
      ai_block,
      { "id" => "g2", "type" => "greeting", "role" => "system", "locked" => true }
    ]
    assert_not @run.valid?
    assert_match(/at most one greeting block/, @run.errors[:blocks].join)
  end

  test "two unsubscribe blocks is invalid" do
    @run.blocks = [
      { "id" => "u1", "type" => "unsubscribe", "role" => "system", "locked" => true },
      ai_block,
      { "id" => "u2", "type" => "unsubscribe", "role" => "system", "locked" => true }
    ]
    assert_not @run.valid?
    assert_match(/at most one unsubscribe block/, @run.errors[:blocks].join)
  end

  test "default_blocks_for save_the_date does NOT seed an RSVP CTA" do
    @run.email_type = "save_the_date"
    real_event = events(:launch_party)
    real_event.actblue_form_url = nil
    blocks = @run.default_blocks_for(real_event)
    types = blocks.map { |b| b["type"] }
    refute_includes types, "cta",
      "save_the_date should not auto-seed a CTA (no RSVP yet, pre-logistics)"
  end

  test "default_blocks_for waitlist_invite does NOT seed a CTA" do
    @run.email_type = "waitlist_invite"
    real_event = events(:launch_party)
    blocks = @run.default_blocks_for(real_event)
    types = blocks.map { |b| b["type"] }
    refute_includes types, "cta",
      "waitlist_invite should not auto-seed a CTA — admin adds if desired"
  end

  test "greeting and unsubscribe system blocks are valid block types" do
    @run.blocks = [
      { "id" => "g", "type" => "greeting", "role" => "system", "locked" => true },
      text_block,
      { "id" => "u", "type" => "unsubscribe", "role" => "system", "locked" => true }
    ]
    assert @run.valid?, @run.errors.full_messages.join("; ")
  end

  test "unknown type is invalid" do
    @run.blocks = [ai_block, { "id" => SecureRandom.uuid, "type" => "wat" }]
    assert_not @run.valid?
    assert_match(/unknown type/, @run.errors[:blocks].join)
  end

  test "valid multi-block list with all types is valid" do
    @run.blocks = [
      ai_block,
      text_block("style" => "body"),
      { "id" => SecureRandom.uuid, "type" => "image", "image_url" => "https://example.com/x.png", "align" => "center" },
      { "id" => SecureRandom.uuid, "type" => "cta", "label" => "RSVP", "url" => "https://example.com/rsvp", "style" => "button" },
      { "id" => SecureRandom.uuid, "type" => "divider", "weight" => "thick" },
      text_block("style" => "signature", "content" => "-Garry")
    ]
    assert @run.valid?, @run.errors.full_messages.join("; ")
  end

  test "default_blocks_for event with actblue url includes tickets cta, wrapped in system blocks" do
    real_event = events(:launch_party)
    real_event.actblue_form_url = "https://secure.actblue.com/donate/x"
    blocks = @run.default_blocks_for(real_event)
    types = blocks.map { |b| b["type"] }
    assert_equal "greeting", types.first
    assert_equal "unsubscribe", types.last
    assert_includes types, "cta"
    cta = blocks.find { |b| b["type"] == "cta" }
    assert_equal "https://secure.actblue.com/donate/x", cta["url"]
  end

  test "default_blocks_for free event (initial_invite) includes a dynamic_url: rsvp cta" do
    @run.email_type = "initial_invite"
    real_event = events(:launch_party)
    real_event.actblue_form_url = nil
    blocks = @run.default_blocks_for(real_event)
    types = blocks.map { |b| b["type"] }
    assert_equal "greeting", types.first
    assert_equal "unsubscribe", types.last
    cta = blocks.find { |b| b["type"] == "cta" }
    assert_equal "rsvp", cta["dynamic_url"]
    assert_nil cta["url"]
  end

  test "default_blocks_for follow_up also seeds the RSVP CTA" do
    @run.email_type = "follow_up"
    real_event = events(:launch_party)
    real_event.actblue_form_url = nil
    blocks = @run.default_blocks_for(real_event)
    cta = blocks.find { |b| b["type"] == "cta" }
    assert_not_nil cta, "follow_up should seed the RSVP CTA"
    assert_equal "rsvp", cta["dynamic_url"]
  end

  test "default_blocks_for nil parent returns greeting + ai + signature + unsubscribe" do
    blocks = @run.default_blocks_for(nil)
    types = blocks.map { |b| b["type"] }
    assert_equal %w[greeting ai text unsubscribe], types
    signature = blocks.find { |b| b["type"] == "text" }
    assert_equal "signature", signature["style"]
  end

  test "generation_instructions prefers the ai block instructions field" do
    @run.blocks = [ai_block("instructions" => "Be playful."), text_block]
    @run.special_instructions = "Legacy note."
    assert_equal "Be playful.", @run.generation_instructions
  end

  test "generation_instructions falls back to special_instructions when ai block is blank" do
    blocks = [ai_block("instructions" => "Be playful."), text_block]
    # Simulate a legacy record whose ai instructions field is empty by mutating in place.
    blocks.first["instructions"] = ""
    @run.blocks = blocks
    @run.special_instructions = "Legacy note."
    # Skip validation since empty ai instructions is invalid — we are testing
    # the accessor, not validity.
    assert_equal "Legacy note.", @run.generation_instructions
  end

  test "generation_instructions returns nil when nothing is set" do
    @run.blocks = [ai_block("instructions" => "x"), text_block]
    @run.blocks.first["instructions"] = nil
    @run.special_instructions = nil
    assert_nil @run.generation_instructions
  end

  test "regenerate! clears content and flips run to generating" do
    @run.update_column(:blocks, [ai_block("instructions" => "original"), text_block])

    email = UserEmail.create!(
      generic_email_run: @run,
      user: users(:verified_user),
      email_type: "generic",
      status: "generated",
      generated_subject: "old subject",
      generated_body: "old",
      final_body: "edited",
      personal_references: { "x" => 1 }
    )
    @run.update!(status: "ready_for_review")

    GenericEmailGenerationJob.stubs(:perform_later).returns(true)
    @run.regenerate!(special_instructions: "Try again.")

    assert_equal "generating", @run.reload.status
    email.reload
    assert_equal "pending", email.status
    assert_nil email.generated_body
    assert_nil email.final_body
    # The ai block should also have the new instructions pushed in.
    ai = @run.blocks.find { |b| b["type"] == "ai" }
    assert_equal "Try again.", ai["instructions"]
  end

  # ──────────────────────────────────────────────────────────────────
  # approve_all!
  #
  # Bulk approval: flips `status: "generated"` → `"approved"` for every
  # matching row on the run and snapshots run.blocks → user_email.blocks
  # (with each row's body substituted into the ai block).
  #
  # The per-row snapshot semantics are the regression risk — if the bulk
  # write swaps bodies between rows, or applies row #1's body to every
  # row, status-only checks would still pass. These tests assert each
  # row's blocks contain ITS OWN body.
  # ──────────────────────────────────────────────────────────────────

  test "approve_all! freezes blocks per row, each with its own body" do
    @run.update_columns(blocks: [
      { "id" => "g", "type" => "greeting", "role" => "system", "locked" => true },
      ai_block,
      { "id" => "u", "type" => "unsubscribe", "role" => "system", "locked" => true }
    ])

    triples = [
      [users(:regular_user),     "Body for regular."],
      [users(:verified_user),    "Body for verified."],
      [users(:passwordless_user), "Body for passwordless."]
    ]
    emails = triples.map do |user, body|
      ue = UserEmail.create!(
        generic_email_run: @run,
        user: user,
        email_type: "generic",
        status: "generated",
        generated_subject: "subj",
        generated_body: body,
        user_context: {},
        post_data: {}
      )
      ue.update!(conversation_id: ue.id)
      ue
    end

    result = @run.approve_all!

    assert_equal triples.size, result[:approved]
    emails.each_with_index do |ue, i|
      ue.reload
      assert_equal "approved", ue.status
      assert_not_nil ue.approved_at
      ai_replacement = ue.blocks.find { |b| b["type"] == "text" && b["style"] == "body" }
      assert_not_nil ai_replacement, "row #{i} should have an AI→text replacement block"
      assert_equal triples[i][1], ai_replacement["content"],
        "row #{i} blocks must contain its OWN body, not another row's"
      types = ue.blocks.map { |b| b["type"] }
      assert_equal %w[greeting text unsubscribe], types,
        "non-AI blocks should pass through unchanged"
    end
  end

  test "approve_all! prefers final_body over generated_body per row" do
    @run.update_columns(blocks: [ai_block])

    ue = UserEmail.create!(
      generic_email_run: @run,
      user: users(:regular_user),
      email_type: "generic",
      status: "generated",
      generated_subject: "subj",
      generated_body: "LLM draft",
      final_body: "Admin edit",
      user_context: {},
      post_data: {}
    )
    ue.update!(conversation_id: ue.id)

    @run.approve_all!

    blocks = ue.reload.blocks
    text = blocks.find { |b| b["type"] == "text" }
    assert_equal "Admin edit", text["content"],
      "approve_all! must use user_email.body (final_body when present), matching single-row approve!"
  end

  test "approve_all! drops the AI block when body is blank (static row)" do
    @run.update_columns(blocks: [
      ai_block,
      { "id" => "sig", "type" => "text", "style" => "signature", "content" => "— Garry" }
    ])

    ue = UserEmail.create!(
      generic_email_run: @run,
      user: users(:regular_user),
      email_type: "generic",
      status: "generated",
      generated_subject: "subj",
      generated_body: "",
      user_context: {},
      post_data: {}
    )
    ue.update!(conversation_id: ue.id)

    @run.approve_all!

    blocks = ue.reload.blocks
    types = blocks.map { |b| b["type"] }
    assert_not_includes types, "ai"
    assert_includes types, "text"
    assert_equal "— Garry", blocks.find { |b| b["type"] == "text" }["content"],
      "non-AI blocks must survive the drop"
  end

  test "approve_all! ignores non-generated rows" do
    @run.update_columns(blocks: [ai_block])

    statuses = %w[generated skipped failed pending approved sending]
    rows = statuses.zip([
      users(:regular_user), users(:verified_user), users(:passwordless_user),
      users(:applicant_user), users(:applicant_user_two), users(:garry_tan)
    ]).map do |status, user|
      ue = UserEmail.create!(
        generic_email_run: @run,
        user: user,
        email_type: "generic",
        status: "pending",
        generated_subject: "subj",
        generated_body: "body for #{status}",
        user_context: {},
        post_data: {}
      )
      ue.update!(conversation_id: ue.id)
      ue.update_columns(status: status) # bypass state-machine guards for setup
      [status, ue]
    end

    result = @run.approve_all!

    assert_equal 1, result[:approved], "only the 'generated' row should be approved"
    rows.each do |original_status, ue|
      ue.reload
      expected = original_status == "generated" ? "approved" : original_status
      assert_equal expected, ue.status,
        "row originally in #{original_status} should end at #{expected}"
    end
  end

  test "approve_all! syncs run.approved_count to the live count" do
    @run.update_columns(blocks: [ai_block])

    [users(:regular_user), users(:verified_user)].each do |user|
      ue = UserEmail.create!(
        generic_email_run: @run,
        user: user,
        email_type: "generic",
        status: "generated",
        generated_subject: "subj",
        generated_body: "body",
        user_context: {},
        post_data: {}
      )
      ue.update!(conversation_id: ue.id)
    end

    @run.update_columns(approved_count: 0) # ensure the counter is stale

    result = @run.approve_all!

    assert_equal 2, result[:approved]
    assert_equal 2, result[:total_approved]
    assert_equal 2, @run.reload.approved_count
  end

  test "approve_all! is a no-op when no rows are in 'generated' state" do
    result = @run.approve_all!
    assert_equal 0, result[:approved]
    assert_equal @run.approved_count, result[:total_approved]
  end
end
