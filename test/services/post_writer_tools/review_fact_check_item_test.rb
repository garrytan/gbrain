require "test_helper"

class PostWriterTools::ReviewFactCheckItemToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: {
        "fact_check_items" => [
          { "id" => "item_1", "severity" => "red", "type" => "actionable", "claim_text" => "62% of the vote",
            "current_text" => "62%", "proposed_text" => "58.4%",
            "analysis" => "SF Elections data shows 58.4%", "category" => "statistic",
            "confidence" => 0.9, "source_url" => "https://sfelections.org",
            "source_title" => "SF Elections" },
          { "id" => "item_2", "severity" => "yellow", "type" => "advisory", "claim_text" => "passed unanimously",
            "current_text" => "unanimously", "proposed_text" => "with broad support",
            "analysis" => "Vote was 8-3, not unanimous", "category" => "context_error",
            "confidence" => 0.85 },
          { "id" => "item_3", "severity" => "green", "type" => "verified", "claim_text" => "The measure passed",
            "analysis" => "Confirmed", "category" => "entity", "confidence" => 0.95 }
        ],
        "fact_check_review" => { "current_index" => 0, "decisions" => {}, "notes" => {} }
      }
    )
    @tool = PostWriterTools::ReviewFactCheckItemTool.new(user: @admin, post: @post, conversation: @conversation)
  end

  test "next returns first unreviewed red/yellow item" do
    result = @tool.call({ "action" => "next" })
    assert_includes result, "Item 1 of 2"
    assert_includes result, "item_1"
    assert_includes result, "62% of the vote"
    assert_includes result, "58.4%"
  end

  test "accept marks item and shows next" do
    result = @tool.call({ "action" => "accept", "item_id" => "item_1" })
    # Should show item_2 now
    assert_includes result, "Item 2 of 2"
    assert_includes result, "item_2"

    @conversation.reload
    assert_equal "accepted", @conversation.working_draft.dig("fact_check_review", "decisions", "item_1")
  end

  test "ignore marks item and shows next" do
    result = @tool.call({ "action" => "ignore", "item_id" => "item_1" })
    assert_includes result, "Item 2 of 2"

    @conversation.reload
    assert_equal "skipped", @conversation.working_draft.dig("fact_check_review", "decisions", "item_1")
  end

  test "accept_all marks all remaining items" do
    result = @tool.call({ "action" => "accept_all" })
    assert_includes result, "Accepted 2 remaining"

    @conversation.reload
    decisions = @conversation.working_draft.dig("fact_check_review", "decisions")
    assert_equal "accepted", decisions["item_1"]
    assert_equal "accepted", decisions["item_2"]
    # Green items are not included in reviewable items
    assert_nil decisions["item_3"]
  end

  test "summary shows decision tally" do
    # Accept one, ignore one
    @tool.call({ "action" => "accept", "item_id" => "item_1" })
    result = @tool.call({ "action" => "summary" })
    assert_includes result, "1** corrections accepted"
    assert_includes result, "1** items pending"
  end

  test "next after all reviewed shows completion message" do
    @tool.call({ "action" => "accept", "item_id" => "item_1" })
    @tool.call({ "action" => "ignore", "item_id" => "item_2" })
    result = @tool.call({ "action" => "next" })
    assert_includes result, "All 2 items reviewed"
    assert_includes result, "apply_fact_check"
  end

  test "returns error when no fact-check items exist" do
    @conversation.update!(working_draft: nil)
    result = @tool.call({ "action" => "next" })
    assert_includes result, "No fact-check results found"
  end

  test "accept without item_id returns error" do
    result = @tool.call({ "action" => "accept" })
    assert_includes result, "provide an item_id"
  end

  test "skips green items in review" do
    # Green items (item_3) should never appear in review
    result = @tool.call({ "action" => "accept_all" })
    @conversation.reload
    decisions = @conversation.working_draft.dig("fact_check_review", "decisions")
    assert_nil decisions["item_3"], "Green items should not be included in review"
  end

  test "displays correct severity labels for red and yellow items" do
    result = @tool.call({ "action" => "next" })
    # First item is red severity — should show High, not Low
    assert_includes result, "🔴 High", "Red severity items must display as High"

    @tool.call({ "action" => "accept", "item_id" => "item_1" })
    result = @tool.call({ "action" => "next" })
    # Second item is yellow severity — should show Medium, not Low
    assert_includes result, "⚠️ Medium", "Yellow severity items must display as Medium"
  end
end
