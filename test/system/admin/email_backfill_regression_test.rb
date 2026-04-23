require "application_system_test_case"

# Regression test for the email run backfill: an existing run (no blocks)
# gets the seeded block list and the renderer produces output containing
# the same key elements as the legacy inlined CTA path (sign-off + ticket
# link).
class Admin::EmailBackfillRegressionTest < ApplicationSystemTestCase
  test "backfill seeds blocks and renderer output contains sign-off and ticket link" do
    event = events(:launch_party)
    event.update_columns(actblue_form_url: "https://secure.actblue.com/donate/test-form") if event.respond_to?(:actblue_form_url) && event.actblue_form_url.blank?

    run = GenericEmailRun.create!(
      name: "Backfill Test",
      event: event,
      email_type: "initial_invite",
      status: "ready_for_review",
      audience_filter: { "audience_choice" => "event_invite_list" },
      total_count: 1,
      triggered_by: "manual",
      blocks: [
        { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "x" }
      ]
    )

    # Simulate the backfill path: clear blocks then re-seed via the concern.
    run.update_columns(blocks: [])
    run.reload
    run.update_columns(blocks: run.default_blocks_for(event))
    run.reload

    assert run.blocks.any? { |b| b["type"] == "ai" }, "expected ai block"
    assert run.blocks.any? { |b| b["type"] == "text" && b["style"] == "signature" }, "expected signature block"

    if event.respond_to?(:actblue_form_url) && event.actblue_form_url.present?
      assert run.blocks.any? { |b| b["type"] == "cta" && b["url"] == event.actblue_form_url }, "expected actblue cta"
    end

    rendered = EmailBlockRenderer.new(
      blocks: run.blocks,
      ai_body: "Welcome paragraph.",
      first_name: "Alex",
      parent: event
    ).render

    assert_includes rendered[:html], "Hi Alex"
    assert_includes rendered[:html], "-Garry"
    if event.respond_to?(:actblue_form_url) && event.actblue_form_url.present?
      assert_includes rendered[:html], event.actblue_form_url
    end
  end
end
