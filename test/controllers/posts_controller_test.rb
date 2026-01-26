require "test_helper"

class PostsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @old_post = Post.create!(
      title: "Old Post",
      slug: "old-post",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      author: users(:admin_user)
    )
    @new_post = Post.create!(
      title: "New Post",
      slug: "new-post",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      author: users(:admin_user)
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
      slug: "draft-post-#{SecureRandom.hex(4)}",
      status: "draft",
      visibility: "public",
      author: users(:admin_user)
    )

    get posts_path

    assert_response :success
    assert_no_match(/Draft Post Should Not Show/, response.body)
  end
end
