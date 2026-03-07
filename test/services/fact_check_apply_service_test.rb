require "test_helper"

class FactCheckApplyServiceTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = Post.create!(
      title: "Test Fact Check Apply",
      status: "draft",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin,
      generation_status: "generated",
      structured_content: {
        "body" => "San Francisco's Board of Supervisors voted 8-3 to approve the new housing policy.\n\nThe policy is expected to create 50,000 new housing units over the next decade.\n\nThe median home price in San Francisco is currently $1.4 million.",
        "fact_check" => {
          "status" => "completed",
          "items" => [
            {
              "id" => "item_1",
              "type" => "actionable",
              "category" => "factual_error",
              "current_text" => "$1.4 million",
              "proposed_text" => "$1.5 million",
              "commentary" => "Updated median price.",
              "context_sentence" => "The median home price in San Francisco is currently $1.4 million"
            }
          ]
        }
      }
    )
  end

  # ─────────────────────────────────────────────────────────
  # Phase 1: Deterministic patching
  # ─────────────────────────────────────────────────────────

  test "applies deterministic patch for accepted actionable item" do
    decisions = { "item_1" => "accepted" }
    result = FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply

    assert_equal 1, result.applied_count
    assert_equal 0, result.skipped_count
    @post.reload
    assert_includes @post.structured_content["body"], "$1.5 million"
    refute_includes @post.structured_content["body"], "$1.4 million"
  end

  test "no corrections when all items ignored" do
    decisions = { "item_1" => "ignored" }
    result = FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply

    assert_equal 0, result.applied_count
    assert_equal 0, result.skipped_count
    @post.reload
    assert_includes @post.structured_content["body"], "$1.4 million"
  end

  # ─────────────────────────────────────────────────────────
  # Phase 2: LLM patching
  # ─────────────────────────────────────────────────────────

  test "advisory item accepted goes through LLM patch" do
    @post.update!(structured_content: {
      "body" => "San Francisco's Board of Supervisors voted 8-3 to approve the new housing policy.\n\nThe policy is expected to create 50,000 new housing units over the next decade.\n\nThe median home price in San Francisco is currently $1.4 million.",
      "fact_check" => {
        "status" => "completed",
        "items" => [
          {
            "id" => "advisory_1",
            "type" => "advisory",
            "commentary" => "Add a citation for the housing units claim.",
            "context_sentence" => "The policy is expected to create 50,000 new housing units over the next decade.",
            "source_url" => "https://sfchronicle.com/housing",
            "source_title" => "SF Chronicle"
          }
        ]
      }
    })

    edited_paragraph = 'The policy is expected to create 50,000 new housing units over the next decade, [per the SF Chronicle](https://sfchronicle.com/housing).'
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: edited_paragraph })

    decisions = { "advisory_1" => "accepted" }
    result = FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply

    assert_equal 1, result.applied_count
    @post.reload
    assert_includes @post.structured_content["body"], "per the SF Chronicle"
    assert_equal "llm", @post.structured_content.dig("fact_check", "patch_methods", "advisory_1")
  end

  # ─────────────────────────────────────────────────────────
  # Body truncation guard
  # ─────────────────────────────────────────────────────────

  test "aborts LLM patches when body would shrink more than 20 percent" do
    # Build a body well over BODY_MIN_FOR_GUARD (500 chars).
    # Each paragraph must be long enough that a ~45% shrink passes the per-paragraph
    # guard (50% threshold) but collectively shrinks body >20%.
    para_a = "A" * 100  # short intro (won't be edited)
    para_b = "B" * 300  # will shrink to ~55% = 165 chars (passes 50% guard)
    para_c = "C" * 300  # will shrink to ~55% = 165 chars (passes 50% guard)
    long_body = "#{para_a}\n\n#{para_b}\n\n#{para_c}"
    # Total ~704 chars. After edits: 100 + 165 + 165 = ~430 chars → ~39% shrinkage (>20%)

    @post.update!(structured_content: {
      "body" => long_body,
      "fact_check" => {
        "status" => "completed",
        "items" => [
          {
            "id" => "llm_1",
            "type" => "advisory",
            "commentary" => "Fix this.",
            "context_sentence" => "B" * 20
          },
          {
            "id" => "llm_2",
            "type" => "advisory",
            "commentary" => "Fix that.",
            "context_sentence" => "C" * 20
          }
        ]
      }
    })

    # Each LLM call returns ~55% of original paragraph (passes per-paragraph guard)
    # but collectively shrinks body >20%
    # Use sequence to return different values on consecutive calls
    stub = AnthropicAdapter.any_instance.stubs(:chat)
    stub.returns({ content: "B" * 165 }).then.returns({ content: "C" * 165 })

    decisions = { "llm_1" => "accepted", "llm_2" => "accepted" }
    result = FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply

    @post.reload
    fc = @post.structured_content["fact_check"]

    # Body should be reverted to pre-LLM state
    assert_equal long_body, @post.structured_content["body"], "Body should be reverted to pre-LLM state"

    # Check that decisions were reverted
    assert_equal "skipped", fc["decisions"]["llm_1"]
    assert_equal "skipped", fc["decisions"]["llm_2"]

    # Check patch_log contains abort event
    abort_event = result.patch_log.find { |e| e["event"] == "body_truncation_abort" }
    assert_not_nil abort_event, "Should log body truncation abort"
    assert abort_event["shrinkage_pct"] > 20
  end

  # ─────────────────────────────────────────────────────────
  # Patch log observability
  # ─────────────────────────────────────────────────────────

  test "stores patch_log in structured_content" do
    decisions = { "item_1" => "accepted" }
    result = FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply

    @post.reload
    patch_log = @post.structured_content.dig("fact_check", "patch_log")
    assert_not_nil patch_log
    assert patch_log.is_a?(Array)

    # Phase 1 entry should exist
    phase1 = patch_log.find { |e| e["phase"] == 1 }
    assert_not_nil phase1, "Should have Phase 1 log entry"
    assert_equal "deterministic", phase1["method"]
    assert phase1["original_body_length"] > 0
    assert phase1["patched_body_length"] > 0
    assert_not_nil phase1["timestamp"]
  end

  test "stores reviewed status and metadata" do
    decisions = { "item_1" => "accepted" }
    FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply

    @post.reload
    fc = @post.structured_content["fact_check"]
    assert_equal "reviewed", fc["status"]
    assert_not_nil fc["reviewed_at"]
    assert_equal @admin.id, fc["reviewed_by_user_id"]
  end

  # ─────────────────────────────────────────────────────────
  # PostVersion snapshot
  # ─────────────────────────────────────────────────────────

  test "creates PostVersion snapshot before applying" do
    decisions = { "item_1" => "accepted" }

    assert_difference "PostVersion.count", 1 do
      FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply
    end

    version = @post.post_versions.last
    assert_equal "fact_check", version.snapshot_trigger
    # Snapshot should contain pre-apply body
    assert_includes version.content_snapshot["structured_content"]["body"], "$1.4 million"
  end

  # ─────────────────────────────────────────────────────────
  # broken_link ineligible skip
  # ─────────────────────────────────────────────────────────

  test "skips broken_link with non-URL proposed_text as ineligible" do
    @post.update!(structured_content: {
      "body" => "See https://example.com/page for details.",
      "fact_check" => {
        "status" => "completed",
        "items" => [
          {
            "id" => "bl_1",
            "type" => "actionable",
            "category" => "broken_link",
            "current_text" => "https://example.com/page",
            "proposed_text" => "Try searching for the updated URL",
            "context_sentence" => "See https://example.com/page for details."
          }
        ]
      }
    })

    decisions = { "bl_1" => "accepted" }
    result = FactCheckApplyService.new(@post, decisions: decisions, user: @admin).apply

    assert_equal 0, result.applied_count
    assert_equal 1, result.skipped_count
    @post.reload
    assert_equal "ineligible", @post.structured_content.dig("fact_check", "patch_methods", "bl_1")
  end
end
