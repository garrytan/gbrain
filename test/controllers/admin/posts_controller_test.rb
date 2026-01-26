require "test_helper"

class Admin::PostsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @old_post = Post.create!(
      title: "Old Post",
      slug: "old-post-admin",
      status: "draft",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_post = Post.create!(
      title: "New Post",
      slug: "new-post-admin",
      status: "draft",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  test "index returns posts in newest_first order" do
    get admin_posts_path

    assert_response :success

    new_post_position = response.body.index(@new_post.title)
    old_post_position = response.body.index(@old_post.title)

    assert_not_nil new_post_position, "New post should appear in response"
    assert_not_nil old_post_position, "Old post should appear in response"
    assert new_post_position < old_post_position, "Newer post should appear before older post"
  end

  test "pending returns posts in newest_first order" do
    # Make posts pending review
    @old_post.update!(generation_status: "generated")
    @new_post.update!(generation_status: "generated")

    get pending_admin_posts_path

    assert_response :success

    new_post_position = response.body.index(@new_post.title)
    old_post_position = response.body.index(@old_post.title)

    assert_not_nil new_post_position, "New post should appear in response"
    assert_not_nil old_post_position, "Old post should appear in response"
    assert new_post_position < old_post_position, "Newer post should appear before older post"
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
