require "test_helper"

class EmailBlockableTest < ActiveSupport::TestCase
  # Use EventEmailRun as the test subject — it includes EmailBlockable.
  setup do
    @run = event_email_runs(:ready_event_run)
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

  test "cta block missing url is invalid" do
    @run.blocks = [ai_block, { "id" => SecureRandom.uuid, "type" => "cta", "label" => "Tickets" }]
    assert_not @run.valid?
    assert_match(/missing url/, @run.errors[:blocks].join)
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

  test "default_blocks_for event with actblue url includes tickets cta" do
    event = OpenStruct.new(actblue_form_url: "https://secure.actblue.com/donate/x")
    # Stub Event class check by passing a real Event-ish object.
    # default_blocks_for uses `is_a?(Event)`, so use a real event fixture.
    real_event = events(:launch_party)
    real_event.actblue_form_url = "https://secure.actblue.com/donate/x"
    blocks = @run.default_blocks_for(real_event)
    types = blocks.map { |b| b["type"] }
    assert_equal "ai", types.first
    assert_includes types, "text"
    assert_includes types, "cta"
  end

  test "default_blocks_for nil parent returns ai + signature only" do
    blocks = @run.default_blocks_for(nil)
    types = blocks.map { |b| b["type"] }
    assert_equal %w[ai text], types
    assert_equal "signature", blocks.last["style"]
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

  test "regenerate! clears content and flips event run to generating" do
    # Seed an ai block so regenerate!'s special_instructions push has a block
    # to merge into. The fixture ready_event_run pre-dates the blocks column.
    @run.update_column(:blocks, [ai_block("instructions" => "original"), text_block])

    email = @run.user_emails.first || UserEmail.create!(
      event_email_run: @run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "generated",
      generated_subject: "old subject",
      generated_body: "old",
      final_body: "edited",
      personal_references: { "x" => 1 }
    )
    email.update!(
      status: "generated",
      generated_body: "old",
      final_body: "edited",
      personal_references: { "x" => 1 }
    )
    @run.update!(status: "ready_for_review")

    EventEmailGenerationJob.stubs(:perform_later).returns(true)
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
end
