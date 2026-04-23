require "application_system_test_case"

# End-to-end fallback coverage for admin Writer Chat.
# Admin side runs the React WriterChat app (reverted to React in f63d9c8e4).
# The newsroom editor shell uses the ported ERB panel — see
# Newsrooms::WriterChatPortTest for that coverage.
class Admin::WriterChatTest < ApplicationSystemTestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
  end

  test "admin writer_chat mounts the React app with post and conversation data" do
    sign_in(@admin)
    visit "/admin/posts/#{@post.id}/writer_chat"

    assert_selector "#writer-chat-app[data-react-component='WriterChat']"
    assert_selector "#writer-chat-app[data-conversation-id]"
  end

  test "admin writer_chat redirects to edit when post has no structured_content" do
    empty_post = Post.create!(
      title: "Empty Admin Post",
      status: "draft",
      newsroom: newsrooms(:garrys_list),
      author: @admin,
    )

    sign_in(@admin)
    visit "/admin/posts/#{empty_post.id}/writer_chat"

    assert_current_path edit_admin_post_path(empty_post)
  end
end
