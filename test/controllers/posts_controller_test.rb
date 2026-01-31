require "test_helper"

class PostsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @old_post = Post.create!(
      title: "Old Post",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_post = Post.create!(
      title: "New Post",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  test "index returns posts in newest_first order" do
    get posts_path

    assert_response :success

    # Check that new post appears before old post in the response body
    new_post_position = response.body.index(@new_post.title)
    old_post_position = response.body.index(@old_post.title)

    assert_not_nil new_post_position, "New post should appear in response"
    assert_not_nil old_post_position, "Old post should appear in response"
    assert new_post_position < old_post_position, "Newer post should appear before older post"
  end

  test "index only shows published posts" do
    draft = Post.create!(
      title: "Draft Post Should Not Show",
      status: "draft",
      visibility: "public",
      author: @admin
    )

    get posts_path

    assert_response :success
    assert_no_match(/Draft Post Should Not Show/, response.body)
  end

  test "index does not show hidden posts" do
    hidden = Post.create!(
      title: "Hidden Post Should Not Show In Index",
      status: "hidden",
      visibility: "public",
      author: @admin
    )

    get posts_path

    assert_response :success
    assert_no_match(/Hidden Post Should Not Show In Index/, response.body)
  end

  test "show allows viewing hidden post by direct URL" do
    hidden = Post.create!(
      title: "Hidden Post Viewable By URL",
      status: "hidden",
      visibility: "public",
      author: @admin
    )

    get post_path(hidden.slug)
    assert_response :success
    assert_match hidden.title, response.body
  end

  # Permaslug tests
  test "show finds post by primary slug" do
    get post_path(@new_post.slug)

    assert_response :success
    assert_match @new_post.title, response.body
  end

  test "show redirects old permaslug to primary slug with 301" do
    post = Post.create!(
      title: "Original Title For Redirect",
      status: "published",
      visibility: "public",
      author: @admin
    )
    old_slug = post.slug  # Callback created this

    # Change slug manually (simulates admin changing slug)
    new_slug = "new-slug-#{SecureRandom.hex(4)}"
    post.update_slug!(new_slug)

    # Old URL should redirect permanently to new slug
    get post_path(old_slug)
    assert_response :moved_permanently
    assert_redirected_to post_path(new_slug)

    # Follow redirect
    follow_redirect!
    assert_response :success
    assert_match post.title, response.body

    # New URL should load directly (no redirect)
    get post_path(new_slug)
    assert_response :success
    assert_match post.title, response.body
  end

  test "show returns 404 for non-existent slug" do
    get post_path("non-existent-slug-#{SecureRandom.hex(8)}")
    assert_response :not_found
  end

  test "show returns 404 for draft post as guest" do
    draft = Post.create!(
      title: "Draft Post",
      status: "draft",
      visibility: "public",
      author: @admin
    )

    get post_path(draft.slug)
    assert_response :not_found
  end

  test "show allows admin to view draft post" do
    sign_in_as(@admin)

    draft = Post.create!(
      title: "Draft Post For Admin",
      status: "draft",
      visibility: "public",
      author: @admin
    )

    get post_path(draft.slug)
    assert_response :success
    assert_match draft.title, response.body
  end

  test "show redirects unverified user from members_only post" do
    unverified = users(:regular_user)  # regular_user has verification_status: unverified
    sign_in_as(unverified)

    members_post = Post.create!(
      title: "Members Only Post",
      status: "published",
      visibility: "members_only",
      author: @admin
    )

    get post_path(members_post.slug)
    assert_redirected_to verification_path
  end

  test "show allows verified user to view members_only post" do
    verified = users(:verified_user)
    sign_in_as(verified)

    members_post = Post.create!(
      title: "Members Only For Verified",
      status: "published",
      visibility: "members_only",
      author: @admin
    )

    get post_path(members_post.slug)
    assert_response :success
    assert_match members_post.title, response.body
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
