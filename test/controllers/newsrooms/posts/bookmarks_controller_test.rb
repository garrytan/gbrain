require "test_helper"

class Newsrooms::Posts::BookmarksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Bookmark Test", status: "draft", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "create bookmarks the post" do
    post newsrooms_post_bookmark_path(@newsroom, @post), params: { body: "Check this" }
    assert_response :redirect
    assert @post.reload.bookmarked_by?(@admin)
  end

  test "update resolves the bookmark" do
    PostNote.create!(post: @post, author: @admin, body: "test")
    patch newsrooms_post_bookmark_path(@newsroom, @post), params: { resolved: "true" }
    assert_response :redirect
    assert @post.bookmark_for(@admin).resolved_at.present?
  end

  test "destroy removes the bookmark" do
    PostNote.create!(post: @post, author: @admin, body: "test")
    delete newsrooms_post_bookmark_path(@newsroom, @post)
    assert_response :redirect
    refute @post.reload.bookmarked_by?(@admin)
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_bookmark_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  # Multi-tenant isolation: an editor of newsroom A must not be able to
  # bookmark/mutate a post that belongs to newsroom B by smuggling B's post
  # slug into A's URL. set_post's posts_scope check should reject the lookup.
  test "cannot bookmark a post from a different newsroom via current newsroom URL" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other Newsroom Post", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user)) # editor of garrys_list, NOT root_access

    post newsrooms_post_bookmark_path(@newsroom, other_post), params: { body: "exfil" }
    assert_response :not_found
    refute other_post.reload.bookmarked_by?(users(:regular_user))
  end

  # Same attack as above, but via the numeric-ID path that newsroom URLs now
  # emit. Guessing another newsroom's post ID must also 404.
  test "cannot bookmark a post from a different newsroom via numeric ID URL" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other Newsroom Post", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user))

    post "/newsrooms/#{@newsroom.slug}/posts/#{other_post.id}/bookmark", params: { body: "exfil" }
    assert_response :not_found
    refute other_post.reload.bookmarked_by?(users(:regular_user))
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
