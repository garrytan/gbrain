require "test_helper"

module Chat
  class ConversationsControllerTest < ActionDispatch::IntegrationTest
    include SessionTestHelper

    setup do
      @user = users(:verified_user)
      sign_in_as(@user)
    end

    test "index redirects to new conversation if user has none" do
      # Clear existing conversations
      @user.chat_conversations.destroy_all

      get chat_conversations_path

      assert_response :redirect
      assert_redirected_to chat_conversation_path(ChatConversation.last)
      assert_equal @user.id, ChatConversation.last.user_id
    end

    test "index shows most recent conversation" do
      conv = @user.chat_conversations.create!(title: "Test Conversation")

      get chat_conversations_path

      assert_response :success
      assert_select "div[data-react-component='ChatApp']"
    end

    test "show displays conversation" do
      conv = @user.chat_conversations.create!(title: "My Chat")

      get chat_conversation_path(conv)

      assert_response :success
    end

    test "show displays conversation title in header" do
      conv = @user.chat_conversations.create!(title: "Housing Questions")

      get chat_conversation_path(conv)

      assert_response :success
      assert_match /Housing Questions/, response.body
    end

    test "create makes new conversation and redirects" do
      assert_difference "@user.chat_conversations.count", 1 do
        post chat_conversations_path
      end

      assert_response :redirect
      assert_redirected_to chat_conversation_path(ChatConversation.last)
    end

    test "destroy soft deletes conversation" do
      conv = @user.chat_conversations.create!(title: "To Delete")

      delete chat_conversation_path(conv)

      assert_response :redirect
      conv.reload
      assert conv.user_deleted_at.present?
    end

    test "cannot access other user's conversation" do
      other_user = users(:admin_user)
      other_conv = other_user.chat_conversations.create!(title: "Private")

      get chat_conversation_path(other_conv)

      # Should get 404 or redirect, not success
      assert_response :not_found
    end

    test "cannot access deleted conversation" do
      conv = @user.chat_conversations.create!(title: "Deleted", user_deleted_at: Time.current)

      get chat_conversation_path(conv)

      assert_response :not_found
    end

    test "chat page mounts React app with data attributes" do
      conv = @user.chat_conversations.create!(title: "Test")

      get chat_conversation_path(conv)

      assert_response :success
      assert_select "div[data-react-component='ChatApp']" do
        assert_select "[data-current-conversation-id='#{conv.id}']"
        assert_select "[data-csrf-token]"
      end
    end

    # --- JSON format tests (React client-side fetching) ---

    test "show.json returns conversation and messages" do
      conv = @user.chat_conversations.create!(title: "JSON Test")
      conv.chat_messages.create!(role: "user", content: "Hello")
      conv.chat_messages.create!(role: "assistant", content: "Hi there!")

      get chat_conversation_path(conv, format: :json)

      assert_response :success
      json = JSON.parse(response.body)
      assert_equal conv.id, json["conversation"]["id"]
      assert_equal "JSON Test", json["conversation"]["title"]
      assert_equal 2, json["messages"].length
      assert_equal "user", json["messages"][0]["role"]
      assert_equal "Hello", json["messages"][0]["content"]
    end

    test "create.json returns new conversation" do
      assert_difference "@user.chat_conversations.count", 1 do
        post chat_conversations_path(format: :json)
      end

      assert_response :success
      json = JSON.parse(response.body)
      assert json["conversation"]["id"].present?
      assert_equal [], json["messages"]
    end

    test "destroy.json returns no content" do
      conv = @user.chat_conversations.create!(title: "To Delete JSON")

      delete chat_conversation_path(conv, format: :json)

      assert_response :no_content
      conv.reload
      assert conv.user_deleted_at.present?
    end

    # --- Admin auth test ---

    test "admin without active membership can access chat" do
      admin = users(:admin_user)
      # Remove membership to test admin bypass
      admin.membership&.update!(status: :expired)
      sign_in_as(admin)

      conv = admin.chat_conversations.create!(title: "Admin Chat")
      get chat_conversation_path(conv)

      assert_response :success
      assert_select "div[data-react-component='ChatApp']"
    end

    test "requires authentication" do
      sign_out

      get chat_conversations_path

      assert_response :redirect
    end

    # ─── Orphaned message retry detection ─────────────────────────

    test "show sets needs-retry when last message is from user (orphaned)" do
      conv = @user.chat_conversations.create!(title: "Interrupted")
      conv.chat_messages.create!(role: "user", content: "Hello")

      get chat_conversation_path(conv)

      assert_response :success
      assert_select "div[data-needs-retry='true']"
      assert_select "div[data-retry-content='Hello']"
    end

    test "show does not set needs-retry when last message is assistant" do
      conv = @user.chat_conversations.create!(title: "Completed")
      conv.chat_messages.create!(role: "user", content: "Hello")
      conv.chat_messages.create!(role: "assistant", content: "Hi there!")

      get chat_conversation_path(conv)

      assert_response :success
      assert_select "div[data-needs-retry='false']"
    end

    test "show does not set needs-retry on empty conversation" do
      conv = @user.chat_conversations.create!(title: "Empty")

      get chat_conversation_path(conv)

      assert_response :success
      assert_select "div[data-needs-retry='false']"
    end

    test "show.json includes needs_retry flag" do
      conv = @user.chat_conversations.create!(title: "Orphaned JSON")
      conv.chat_messages.create!(role: "user", content: "Test")

      get chat_conversation_path(conv, format: :json)

      json = JSON.parse(response.body)
      assert_equal true, json["needs_retry"]
    end

    # ─── Reading topics for topic chip reordering ───────────────────

    test "show passes reading-topics data attribute when user has reading history" do
      conv = @user.chat_conversations.create!(title: "New Chat")
      # No messages = needs_greeting = true → reading_topics computed
      post = posts(:published_post)
      channel = channels(:housing)
      PostClassification.create!(post: post, channel: channel)
      @user.article_views.create!(post: post, duration_seconds: 180, visited_at: 1.day.ago)

      get chat_conversation_path(conv)

      assert_response :success
      assert_select "div[data-reading-topics]" do |elements|
        topics = JSON.parse(elements.first["data-reading-topics"])
        assert_includes topics, "Housing & YIMBY"
      end
    end

    test "show does not pass reading-topics when user has no reading history" do
      conv = @user.chat_conversations.create!(title: "New Chat No History")
      @user.article_views.destroy_all

      get chat_conversation_path(conv)

      assert_response :success
      # reading_topics is nil → data attribute is empty
      assert_select "div[data-react-component='ChatApp']" do |elements|
        raw = elements.first["data-reading-topics"]
        assert raw.blank? || raw == "", "Expected no reading topics data"
      end
    end

    # ─── Writer Chat edit_plan in JSON response ─────────────

    test "show JSON includes edit_plan when working_draft present" do
      conv = @user.chat_conversations.create!(
        title: "Writer Chat Test",
        context_type: "Post",
        context_id: posts(:published_post).id,
        working_draft: {
          "strategy" => "surgical_edit",
          "notes_summary" => "Sharpen the lede",
          "edits" => [{ "type" => "revise_section", "section_index" => 0, "editorial_notes" => "fix" }]
        }
      )

      get chat_conversation_path(conv), headers: { "Accept" => "application/json" }
      assert_response :success

      json = JSON.parse(response.body)
      assert json.key?("edit_plan"), "JSON response should include edit_plan"
      assert_equal "surgical_edit", json["edit_plan"]["strategy"]
      assert_equal 1, json["edit_plan"]["edits"].length
    end

    test "show JSON omits edit_plan when working_draft is nil" do
      conv = @user.chat_conversations.create!(title: "Regular Chat")

      get chat_conversation_path(conv), headers: { "Accept" => "application/json" }
      assert_response :success

      json = JSON.parse(response.body)
      refute json.key?("edit_plan"), "JSON response should not include edit_plan when nil"
    end

    # ─── Image workshop selection ─────────────────────────

    test "select_workshop_image updates working_draft and sets featured image on post" do
      admin = users(:admin_user)
      sign_in_as(admin)

      post = posts(:published_post)
      # Create a real ContentMedia for the selection
      source = ContentSource.create!(source_type: :ai_generated_image, source_url: "ai-image://test", crawl_status: :crawl_complete)
      media = source.content_media.create!(media_type: :photo, processing_status: :complete)

      conv = admin.chat_conversations.create!(
        title: "Image Workshop",
        context: post,
        working_draft: {
          "image_workshop" => {
            "concepts" => ["falcon in flight", "dam with open gates"],
            "media_ids" => [media.id, media.id + 999],
            "statuses" => %w[ready ready],
            "status" => "images_ready"
          }
        }
      )

      patch select_workshop_image_chat_conversation_path(conv),
        params: { media_id: media.id, index: 1 },
        headers: { "Content-Type" => "application/json" },
        as: :json

      assert_response :success
      json = JSON.parse(response.body)
      assert_equal 1, json["selected_index"]
      assert_equal true, json["featured_set"]

      conv.reload
      assert_equal 1, conv.working_draft.dig("image_workshop", "selected_index")

      post.reload
      assert_equal media.id, post.featured_content_media_id
    end

    test "select_workshop_image rejects invalid media_id" do
      admin = users(:admin_user)
      sign_in_as(admin)

      conv = admin.chat_conversations.create!(
        title: "Image Workshop",
        working_draft: {
          "image_workshop" => {
            "concepts" => ["falcon"],
            "media_ids" => [101],
            "statuses" => ["ready"],
            "status" => "images_ready"
          }
        }
      )

      patch select_workshop_image_chat_conversation_path(conv),
        params: { media_id: 999, index: 1 },
        headers: { "Content-Type" => "application/json" },
        as: :json

      assert_response :unprocessable_entity
    end

    test "select_workshop_image rejects when no workshop data" do
      admin = users(:admin_user)
      sign_in_as(admin)

      conv = admin.chat_conversations.create!(title: "No Workshop")

      patch select_workshop_image_chat_conversation_path(conv),
        params: { media_id: 101, index: 1 },
        headers: { "Content-Type" => "application/json" },
        as: :json

      assert_response :unprocessable_entity
    end

    test "select_workshop_image cannot access other user's conversation" do
      other_user = users(:admin_user)
      other_conv = other_user.chat_conversations.create!(
        title: "Private Workshop",
        working_draft: {
          "image_workshop" => { "media_ids" => [101], "status" => "images_ready" }
        }
      )

      patch select_workshop_image_chat_conversation_path(other_conv),
        params: { media_id: 101, index: 1 },
        as: :json

      assert_response :not_found
    end

    test "select_workshop_image returns error when media no longer exists in DB" do
      admin = users(:admin_user)
      sign_in_as(admin)

      source = ContentSource.create!(source_type: :ai_generated_image, source_url: "ai-image://ghost", crawl_status: :crawl_complete)
      media = source.content_media.create!(media_type: :photo, processing_status: :complete)
      ghost_id = media.id
      media.destroy!

      conv = admin.chat_conversations.create!(
        title: "Image Workshop",
        working_draft: {
          "image_workshop" => {
            "concepts" => ["falcon"],
            "media_ids" => [ghost_id],
            "statuses" => ["ready"],
            "status" => "images_ready"
          }
        }
      )

      patch select_workshop_image_chat_conversation_path(conv),
        params: { media_id: ghost_id, index: 1 },
        as: :json

      assert_response :unprocessable_entity
      json = JSON.parse(response.body)
      assert_equal "Image no longer exists", json["error"]
    end

    test "select_workshop_image rejects non-admin members" do
      # @user is verified_user (member, not admin) — should get 403
      conv = @user.chat_conversations.create!(
        title: "Workshop",
        working_draft: {
          "image_workshop" => { "media_ids" => [101], "status" => "images_ready" }
        }
      )

      patch select_workshop_image_chat_conversation_path(conv),
        params: { media_id: 101, index: 1 },
        as: :json

      assert_response :forbidden
    end

    # ─── blocked user rejection ───────────────────────

    test "blocked user with active membership is rejected from chat" do
      @user.block!(by: users(:admin_user))

      # Session was destroyed by block!, so sign in again to test require_member
      sign_in_as(@user)
      get chat_conversations_path

      # resume_session destroys the session for blocked users, redirecting to login
      assert_response :redirect
    end

    private

    def sign_out
      delete session_path
    end
  end
end
