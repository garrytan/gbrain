require "test_helper"

class DynamicUrlResolverTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @event = events(:launch_party)
    @run = GenericEmailRun.new(
      name: "Test",
      email_type: "initial_invite",
      status: "ready_for_review",
      event: @event,
      blocks: []
    )
    @run.save!(validate: false)
    @user_email = UserEmail.create!(
      user: @user,
      generic_email_run: @run,
      email_type: "generic",
      status: "approved",
      approved_at: Time.current,
      generated_subject: "x",
      generated_body: "body",
      user_context: {},
      post_data: {}
    )
  end

  test "resolves dynamic_url: rsvp to a concrete per-user RSVP URL" do
    resolver = DynamicUrlResolver.new(@user_email)
    resolved = resolver.resolve([
      { "id" => "c", "type" => "cta", "style" => "button", "label" => "RSVP Now", "dynamic_url" => "rsvp" }
    ])

    cta = resolved.first
    assert_nil cta["dynamic_url"], "dynamic_url should be stripped after resolution"
    assert cta["url"].to_s.include?("/rsvp/"), "resolved url should be a real RSVP URL; got #{cta['url'].inspect}"
    assert_equal "RSVP Now", cta["label"]
  end

  test "leaves static CTAs (with url) unchanged" do
    resolver = DynamicUrlResolver.new(@user_email)
    original = { "id" => "c", "type" => "cta", "label" => "Apply", "url" => "https://example.com/apply" }
    resolved = resolver.resolve([original])
    assert_equal "https://example.com/apply", resolved.first["url"]
  end

  test "leaves non-CTA blocks unchanged" do
    resolver = DynamicUrlResolver.new(@user_email)
    text_block = { "id" => "t", "type" => "text", "content" => "hi" }
    assert_equal [text_block], resolver.resolve([text_block])
  end

  test "generates a fresh RSVP token on each call (not a stored snapshot)" do
    # This is the whole reason resolution lives here and not in the approval
    # service — tokens expire in 30 days. Two resolves of the same CTA must
    # produce URLs with different signed-payload cores (expiry changes even
    # if user/event don't).
    resolver = DynamicUrlResolver.new(@user_email)
    block = { "id" => "c", "type" => "cta", "label" => "RSVP", "dynamic_url" => "rsvp" }

    first = resolver.resolve([block]).first["url"]
    travel 1.minute
    second = resolver.resolve([block]).first["url"]

    # Both are RSVP URLs
    assert first.include?("/rsvp/")
    assert second.include?("/rsvp/")
    # Signed payloads differ (expiry baked in)
    refute_equal first, second, "token should regenerate fresh on each send"
  end

  test "passes through unknown dynamic_url values without raising" do
    resolver = DynamicUrlResolver.new(@user_email)
    block = { "id" => "c", "type" => "cta", "label" => "?", "dynamic_url" => "future_feature" }
    resolved = resolver.resolve([block])
    assert_equal "future_feature", resolved.first["dynamic_url"],
      "unknown dynamic_url should pass through unresolved (logged, not raised)"
  end

  test "passes through dynamic rsvp when the run has no event" do
    @run.update_columns(event_id: nil)
    resolver = DynamicUrlResolver.new(@user_email.reload)
    block = { "id" => "c", "type" => "cta", "label" => "RSVP", "dynamic_url" => "rsvp" }
    resolved = resolver.resolve([block])
    # Safer to pass through than to raise — admin sees the broken CTA in
    # the sent email and fixes the template; we don't fail the whole send.
    assert_equal "rsvp", resolved.first["dynamic_url"]
  end
end
