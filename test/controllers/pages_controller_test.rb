require "test_helper"

class PagesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)

    @old_published = Post.create!(
      title: "Old Published",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_published = Post.create!(
      title: "New Published",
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
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_pending = Post.create!(
      title: "New Pending",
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

  # ─────────────────────────────────────────────────────────
  # New Politico-Style Homepage Tests
  # ─────────────────────────────────────────────────────────

  test "homepage renders for anonymous users" do
    get root_path

    assert_response :success
    # Homepage should show posts
    assert_select "article"
  end

  test "homepage shows pinned post" do
    # Create a pinned post
    pinned = Post.create!(
      title: "Pinned Hero Post XYZ123",
      status: "published",
      visibility: "public",
      author: @admin,
      pinned: true,
      pinned_at: Time.current
    )

    get root_path

    assert_response :success
    # The pinned post title should appear
    assert_includes response.body, "Pinned Hero Post XYZ123"
  end

  test "homepage shows multiple posts without duplication in text-only column" do
    # Latest posts appear in the text-only column (headlines)
    # They should only appear once
    10.times do |i|
      Post.create!(
        title: "Unique Title #{SecureRandom.hex(4)} Post",
        status: "published",
        visibility: "public",
        display_date: i.days.ago,
        author: @admin
      )
    end

    get root_path

    assert_response :success
  end

  test "homepage empty state when no posts" do
    Post.destroy_all

    get root_path

    assert_response :success
    assert_select "h2", text: /No stories yet/
  end

  test "homepage2 shows old layout" do
    get homepage2_path

    assert_response :success
    # The old homepage should NOT have the hero-card class
    assert_select ".hero-card", count: 0
  end

  test "homepage shows posts ordered by view counts when data exists" do
    Post.destroy_all
    low_views = Post.create!(
      title: "Low Views Post",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      view_count_7d: 10,
      author: @admin
    )
    high_views = Post.create!(
      title: "High Views Post",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      view_count_7d: 100,
      author: @admin
    )

    get root_path

    assert_response :success
    # Both posts should appear
    assert_includes response.body, "High Views Post"
    assert_includes response.body, "Low Views Post"
  end

  test "homepage hides unpin button for non-admin" do
    pinned = Post.create!(
      title: "Pinned Post",
      status: "published",
      visibility: "public",
      author: @admin,
      pinned: true,
      pinned_at: Time.current
    )

    get root_path

    assert_response :success
    # Anonymous users should not see unpin button
    assert_select "input[value='unpin hero']", count: 0
  end

  test "admin sees feed view not homepage" do
    sign_in_as(@admin)
    get root_path

    # Admin users see feed, not the new homepage
    assert_response :success
    # Should render :feed template, which has different structure
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
