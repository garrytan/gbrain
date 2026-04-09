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

  test "show redirects when post has no structured_content" do
    @post.update!(structured_content: {})
    get newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_redirected_to edit_newsrooms_post_path(@newsroom, @post)
  end

  test "show renders writer chat" do
    get newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_response :success
  end

  test "create rejects when no edit plan saved" do
    ChatConversation.find_or_create_by!(user: @admin, context_type: "Post", context_id: @post.id)
    post newsrooms_post_writer_chat_path(@newsroom, @post), as: :json
    assert_response :unprocessable_entity
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_writer_chat_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
