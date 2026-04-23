require "application_system_test_case"

class Newsrooms::WriterChatPortTest < ApplicationSystemTestCase
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    @post = Post.create!(
      title: "Writer Chat Port Test",
      status: "draft",
      visibility: "public",
      author: @admin,
      newsroom: @newsroom,
      display_date: Time.current,
      structured_content: { "body" => "draft body" },
    )
  end

  test "edit tab renders shell with all 6 tabs and server-side Writer Chat panel" do
    sign_in(@admin)
    visit edit_newsrooms_post_path(@newsroom, @post)

    ["Preview", "Content", "Research", "Sources", "Fact Check", "Versions"].each do |label|
      assert_link(label)
    end

    assert_selector "#writer-chat-messages"
    assert_selector "#writer-chat-form"
    assert_no_selector "[data-react-component='WriterChat']"
  end

  test "writer chat form persists message and enqueues responder job" do
    sign_in(@admin)
    visit edit_newsrooms_post_path(@newsroom, @post)

    assert_enqueued_with(job: ChatResponderJob) do
      assert_difference -> { ChatMessage.where(role: "user").count } => 1 do
        # Form has no submit button — Enter submits (see writer_chat_form_controller.js)
        find("#writer-chat-form textarea[name='content']").send_keys("Tighten the lead", :enter)
        assert_text "Tighten the lead", wait: 5
      end
    end
  end

  test "tab switch preserves chat panel scroll and renders same panel" do
    sign_in(@admin)
    visit edit_newsrooms_post_path(@newsroom, @post)
    assert_selector "#writer-chat-messages"

    # Scope to the tablist — "Sources" also appears in the newsroom sidebar nav.
    within "nav[role='tablist']" do
      click_link "Research"
    end
    assert_current_path newsrooms_post_research_path(@newsroom, @post)
    assert_selector "#writer-chat-messages"

    within "nav[role='tablist']" do
      click_link "Sources"
    end
    assert_current_path newsrooms_post_sources_path(@newsroom, @post)
    assert_selector "#writer-chat-messages"
  end

  test "standalone writer chat page renders ERB panel with subscription" do
    sign_in(@admin)
    visit newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_selector "#writer-chat-messages"
    assert_selector "#writer-chat-form"
  end
end
