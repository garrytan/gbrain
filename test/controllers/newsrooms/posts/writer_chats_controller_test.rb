require "test_helper"

class Newsrooms::Posts::WriterChatsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Writer Chat Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      structured_content: { "body" => "draft body" })
  end

  test "show renders writer chat panel" do
    get newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_response :success
    assert_match(/writer-chat-panel|writer-chat-standalone/, response.body)
  end

  test "create persists user message and enqueues ChatResponderJob" do
    assert_difference -> { ChatMessage.where(role: "user").count } => 1 do
      assert_enqueued_with(job: ChatResponderJob) do
        post newsrooms_post_writer_chat_path(@newsroom, @post),
          params: { content: "Tighten the lead" }
      end
    end

    assert_response :success
    assert_equal Mime[:turbo_stream], response.media_type
    assert_match(/Tighten the lead/, response.body)
    assert_match(/writer-chat-pending/, response.body)

    msg = ChatMessage.where(role: "user").order(:created_at).last
    assert_equal "Tighten the lead", msg.content
  end

  test "create with blank content does not enqueue" do
    assert_no_enqueued_jobs(only: ChatResponderJob) do
      post newsrooms_post_writer_chat_path(@newsroom, @post), params: { content: "   " }
    end
    assert_response :no_content
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  test "non-member cannot create in a newsroom they do not belong to" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current,
      structured_content: { "body" => "b" })
    sign_in_as(users(:regular_user))

    post newsrooms_post_writer_chat_path(other_newsroom, other_post), params: { content: "hi" }
    assert_response :redirect
    assert_not_equal 200, response.status
  end

  test "destroy soft-deletes the current conversation" do
    post newsrooms_post_writer_chat_path(@newsroom, @post), params: { content: "seed" }
    conversation = ChatConversation.find_by!(user: @admin, context_type: "Post", context_id: @post.id)
    assert_nil conversation.user_deleted_at

    delete newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_response :see_other

    assert_not_nil conversation.reload.user_deleted_at
  end

  test "next show after destroy creates a fresh conversation" do
    post newsrooms_post_writer_chat_path(@newsroom, @post), params: { content: "seed" }
    original = ChatConversation.find_by!(user: @admin, context_type: "Post", context_id: @post.id)

    delete newsrooms_post_writer_chat_path(@newsroom, @post)
    get newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_response :success

    fresh = ChatConversation.visible.find_by!(user: @admin, context_type: "Post", context_id: @post.id)
    assert_not_equal original.id, fresh.id
    assert_equal 0, fresh.chat_messages.count
  end

  test "show sweeps stale async job tracking" do
    @post.update_columns(
      generation_status: "generating",
      async_job_type: "post_writer",
      async_job_started_at: 2.hours.ago,
    )

    get newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_response :success

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
