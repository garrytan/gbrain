require "application_system_test_case"

# Full plan → execute flow from the browser's perspective.
# A single assistant ChatMessage carries both tool calls (create_edit_plan +
# execute_edit_plan) in metadata — the rich cards must render in the panel
# and remain stable when the writer switches tabs.
class Newsrooms::WriterChatPlanExecuteTest < ApplicationSystemTestCase
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    @post = Post.create!(
      title: "Plan Execute System Test",
      status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom,
      display_date: Time.current,
      structured_content: { "body" => "## Intro\n\nOriginal body." },
    )
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
    )
    @conversation.add_user_message("Tighten the lead")

    plan_input = {
      "strategy" => "surgical_edit",
      "notes_summary" => "Tighten the lead.",
      "edits" => [
        { "type" => "revise_section", "section_index" => 0,
          "section_header" => "Intro",
          "editorial_notes" => "Cut filler, lead with the number." },
      ],
    }
    execute_output = { "status" => "complete" }

    @assistant_message = @conversation.add_assistant_message(
      "Here's the plan, running it now.",
      metadata: {
        "tool_calls" => [
          { "name" => "create_edit_plan", "input" => plan_input, "output" => plan_input },
          { "name" => "execute_edit_plan", "input" => {}, "output" => execute_output },
        ],
      },
    )
  end

  test "plan and execute tool cards both render in panel" do
    sign_in(@admin)
    visit edit_newsrooms_post_path(@newsroom, @post)

    assert_selector ".tool-card--create-edit-plan", text: /Edit plan/i
    assert_text "Tighten the lead"
    assert_text "Revise Section 0: Intro"

    assert_selector ".tool-card--execute-edit-plan", text: /Apply edits/i
    assert_selector ".tool-card--execute-edit-plan", text: /Edits applied/i
  end

  test "cards persist after tab switch to Research" do
    sign_in(@admin)
    visit edit_newsrooms_post_path(@newsroom, @post)
    assert_selector ".tool-card--create-edit-plan"

    click_link "Research"
    assert_current_path newsrooms_post_research_path(@newsroom, @post)
    assert_selector ".tool-card--create-edit-plan"
    assert_selector ".tool-card--execute-edit-plan"
  end
end
