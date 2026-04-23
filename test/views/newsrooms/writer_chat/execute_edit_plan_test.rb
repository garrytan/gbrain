require "test_helper"

module Newsrooms
  module WriterChat
  end
end

class Newsrooms::WriterChat::ExecuteEditPlanTest < ActionView::TestCase
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:admin_user)
    @post = Post.create!(title: "Execute Plan Post", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
    @message = ChatMessage.new(id: 1, role: "assistant", content: "")
  end

  test "header label is always Apply edits" do
    html = render_card
    assert_match(/Apply edits/, html)
  end

  test "shows Editing post… when post is generation_processing" do
    @post.update_columns(generation_status: "generating")
    html = render_card
    assert_match(/Editing post/, html)
    assert_match(/Writer is applying the plan/, html)
  end

  test "shows Editing post… when post is in writer_step_* state" do
    # Bypass validation: writer_editing? skips generation_status inclusion check,
    # but update_columns avoids the validator entirely.
    @post.update_columns(generation_status: "writer_step_1_of_3")
    html = render_card
    assert_match(/Editing post/, html)
  end

  test "shows Failed when generation_status is failed" do
    @post.update_columns(generation_status: "failed")
    html = render_card
    assert_match(/Failed/, html)
    # "Running" helper text should NOT appear
    assert_no_match(/Writer is applying the plan/, html)
  end

  test "shows Edits applied when post is idle" do
    # generation_status is NOT NULL with default "manual", so represent "idle"
    # (not locked, not failed) with "generated" — the post-edit terminal state.
    @post.update_columns(generation_status: "generated")
    html = render_card
    assert_match(/Edits applied/, html)
    assert_no_match(/Writer is applying the plan/, html)
  end

  private

  def render_card
    render partial: "newsrooms/writer_chat/tool_calls/execute_edit_plan",
      locals: {
        tool_call: { "name" => "execute_edit_plan" },
        post: @post,
        message: @message,
      }
  end
end
