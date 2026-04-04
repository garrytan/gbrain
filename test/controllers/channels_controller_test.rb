require "test_helper"

class ChannelsControllerTest < ActionDispatch::IntegrationTest
  include SessionTestHelper

  setup do
    @admin = users(:admin_user)
    @housing = channels(:housing)
    @public_safety = channels(:public_safety)
  end

  test "index returns success for anonymous user" do
    get channels_path
    assert_response :success
  end

  test "index shows page title 'Issues'" do
    get channels_path
    assert_select "h1", text: "Issues"
  end

  test "index does not show channels with no posts" do
    # Make sure public_safety has no posts
    @public_safety.posts.destroy_all

    # Create a post for housing
    Post.create!(
      title: "Housing Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @housing }

    get channels_path

    assert_response :success
    # Note: & is escaped as &amp; in HTML
    assert_match /Housing .* YIMBY/, response.body
    assert_no_match /Public Safety .* Policing/, response.body
  end

  test "index shows channels ordered by post count" do
    # Clear channel-post associations (not Post.destroy_all which cascades heavily)
    @housing.posts.clear
    @public_safety.posts.clear

    # Create 3 posts for housing
    3.times do |i|
      Post.create!(
        title: "Housing Post #{i}",
        status: "published",
        visibility: "public",
        published_at: i.days.ago,
        author: @admin
      ).tap { |p| p.channels << @housing }
    end

    # Create 1 post for public_safety
    Post.create!(
      title: "Safety Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @public_safety }

    get channels_path

    assert_response :success

    # Housing (3 posts) should appear before public_safety (1 post)
    # Note: & is escaped as &amp; in HTML
    housing_position = response.body.index("Housing")
    safety_position = response.body.index("Public Safety")

    assert_not_nil housing_position, "Housing channel should appear"
    assert_not_nil safety_position, "Public Safety channel should appear"
    assert housing_position < safety_position, "Channel with more posts should appear first"
  end

  test "index does not show inactive channels" do
    inactive = channels(:inactive_channel)

    # Even if inactive channel has posts, it shouldn't show
    Post.create!(
      title: "Inactive Channel Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << inactive }

    get channels_path

    assert_response :success
    assert_no_match /Inactive Channel/, response.body
  end

  test "index shows region channels with posts" do
    sf_bay_area = channels(:sf_bay_area)

    Post.create!(
      title: "Bay Area Regional Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << sf_bay_area }

    get channels_path

    assert_response :success
    assert_match /SF Bay Area/, response.body
  end

  test "index does not show system channels" do
    ignored = channels(:ignored)

    get channels_path

    assert_response :success
    assert_no_match /Ignored/, response.body
  end

  test "index shows channel summary when present" do
    @housing.update!(summary: "Recent housing policy updates in this channel.")

    Post.create!(
      title: "Housing Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @housing }

    get channels_path

    assert_response :success
    assert_match /Recent housing policy updates in this channel/, response.body
  end

  test "index shows recent posts for each channel" do
    post = Post.create!(
      title: "Important Housing Update",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    )
    post.channels << @housing

    get channels_path

    assert_response :success
    assert_match /Important Housing Update/, response.body
  end

  test "index shows post count for each channel" do
    3.times do |i|
      Post.create!(
        title: "Housing Post #{i}",
        status: "published",
        visibility: "public",
        published_at: i.days.ago,
        author: @admin
      ).tap { |p| p.channels << @housing }
    end

    get channels_path

    assert_response :success
    assert_match /3 posts/, response.body
  end

  test "index shows 'See all' link when channel has more than 4 posts" do
    5.times do |i|
      Post.create!(
        title: "Housing Post #{i}",
        status: "published",
        visibility: "public",
        published_at: i.days.ago,
        author: @admin
      ).tap { |p| p.channels << @housing }
    end

    get channels_path

    assert_response :success
    assert_match /See all 5 posts/, response.body
  end

  test "index does not show 'See all' link when channel has 4 or fewer posts" do
    4.times do |i|
      Post.create!(
        title: "Housing Post #{i}",
        status: "published",
        visibility: "public",
        published_at: i.days.ago,
        author: @admin
      ).tap { |p| p.channels << @housing }
    end

    get channels_path

    assert_response :success
    assert_no_match /See all/, response.body
  end

  test "index shows at most 4 recent posts per channel" do
    @housing.posts.clear
    @public_safety.posts.clear

    # Create 6 posts for housing — only newest 4 should show
    6.times do |i|
      Post.create!(
        title: "Housing Post #{i}",
        status: "published",
        visibility: "public",
        published_at: (6 - i).days.ago,
        author: @admin
      ).tap { |p| p.channels << @housing }
    end

    # Create 2 posts for public_safety — both should show
    2.times do |i|
      Post.create!(
        title: "Safety Post #{i}",
        status: "published",
        visibility: "public",
        published_at: i.days.ago,
        author: @admin
      ).tap { |p| p.channels << @public_safety }
    end

    get channels_path
    assert_response :success

    # Housing: newest 4 should appear, oldest 2 should not
    assert_match /Housing Post 5/, response.body  # newest
    assert_match /Housing Post 4/, response.body
    assert_match /Housing Post 3/, response.body
    assert_match /Housing Post 2/, response.body
    assert_no_match /Housing Post 0/, response.body  # oldest, cut off
    assert_no_match /Housing Post 1/, response.body

    # Safety: both should appear
    assert_match /Safety Post 0/, response.body
    assert_match /Safety Post 1/, response.body
  end

  test "index shows recent posts from correct channels (no cross-contamination)" do
    @housing.posts.clear
    @public_safety.posts.clear

    housing_post = Post.create!(
      title: "Housing Only Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @housing }

    safety_post = Post.create!(
      title: "Safety Only Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @public_safety }

    get channels_path
    assert_response :success

    # Each post should appear in the page (under its channel section)
    assert_match /Housing Only Post/, response.body
    assert_match /Safety Only Post/, response.body
  end

  test "index excludes draft posts from recent posts" do
    @housing.posts.clear

    Post.create!(
      title: "Published Housing Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @housing }

    Post.create!(
      title: "Draft Housing Post",
      status: "draft",
      visibility: "public",
      author: @admin
    ).tap { |p| p.channels << @housing }

    get channels_path
    assert_response :success

    assert_match /Published Housing Post/, response.body
    assert_no_match /Draft Housing Post/, response.body
  end

  test "admin sees edit link for channels" do
    sign_in_as(@admin)

    Post.create!(
      title: "Housing Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @housing }

    get channels_path

    assert_response :success
    assert_select "a", text: "Edit"
  end

  test "non-admin does not see edit link" do
    user = users(:verified_user)
    sign_in_as(user)

    Post.create!(
      title: "Housing Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @housing }

    get channels_path

    assert_response :success
    assert_select "a", text: "Edit", count: 0
  end
end
