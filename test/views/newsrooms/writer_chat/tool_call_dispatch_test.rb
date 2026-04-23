require "test_helper"

module Newsrooms
  module WriterChat
  end
end

class Newsrooms::WriterChat::ToolCallDispatchTest < ActionView::TestCase
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:admin_user)
    @post = Post.create!(title: "Tool Dispatch Post", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
    @message = ChatMessage.new(id: 99, role: "assistant", content: "")
  end

  test "renders specific partial when one exists for the tool name" do
    html = render partial: "newsrooms/writer_chat/tool_call",
      locals: {
        tool_call: { "name" => "create_edit_plan", "input" => { "strategy" => "Tighten lead" } },
        post: @post,
        message: @message,
      }
    assert_match(/Edit plan/, html)
    # The partial lowercases the strategy via humanize.downcase, so match
    # case-insensitively.
    assert_match(/tighten lead/i, html)
  end

  test "falls back to _generic for unknown tool names" do
    html = render partial: "newsrooms/writer_chat/tool_call",
      locals: {
        tool_call: { "name" => "totally_fake_tool_xyz", "input" => { "foo" => "bar" } },
        post: @post,
        message: @message,
      }
    assert_match(/tool-card--generic/, html)
    assert_match(/Totally fake tool xyz/i, html)
  end

  test "generic renders without crashing on empty payload" do
    html = render partial: "newsrooms/writer_chat/tool_calls/generic",
      locals: {
        tool_call: { "name" => "unknown" },
        post: @post,
        message: @message,
      }
    assert_match(/Unknown/, html)
  end
end
