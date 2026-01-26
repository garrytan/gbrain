require "test_helper"

class PagesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)

    @old_published = Post.create!(
      title: "Old Published",
      slug: "old-published",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_published = Post.create!(
      title: "New Published",
      slug: "new-published",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  test "home shows published posts in newest_first order for anonymous users" do
    get root_path

    assert_response :success

    new_pos = response.body.index(@new_published.title)
    old_pos = response.body.index(@old_published.title)

    assert_not_nil new_pos, "New post should appear"
    assert_not_nil old_pos, "Old post should appear"
    assert new_pos < old_pos, "Newer post should appear before older post"
  end

  test "home shows published posts in newest_first order for logged in users" do
    sign_in_as(@regular)
    get root_path

    assert_response :success

    new_pos = response.body.index(@new_published.title)
    old_pos = response.body.index(@old_published.title)

    assert_not_nil new_pos, "New post should appear"
    assert_not_nil old_pos, "Old post should appear"
    assert new_pos < old_pos, "Newer post should appear before older post"
  end

  test "home shows pending posts in newest_first order for admins" do
    @old_pending = Post.create!(
      title: "Old Pending",
      slug: "old-pending",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_pending = Post.create!(
      title: "New Pending",
      slug: "new-pending",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )

    sign_in_as(@admin)
    get root_path

    assert_response :success

    new_pos = response.body.index(@new_pending.title)
    old_pos = response.body.index(@old_pending.title)

    assert_not_nil new_pos, "New pending post should appear"
    assert_not_nil old_pos, "Old pending post should appear"
    assert new_pos < old_pos, "Newer pending post should appear before older"
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
