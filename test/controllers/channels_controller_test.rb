require "test_helper"

class ChannelsControllerTest < ActionDispatch::IntegrationTest
  include SessionTestHelper

  setup do
    @admin = users(:admin_user)
    @housing = channels(:housing)
  end

  test "index returns success for anonymous user" do
    get channels_path
    assert_response :success
  end

  test "index shows page title 'What's Happening'" do
    get channels_path
    assert_select "h1", text: "What's Happening"
  end

  test "index shows published stories" do
    story = Story.create!(
      title: "Housing Crisis Deepens",
      tldr: "SF's housing policies are failing.",
      status: "published",
      post_count: 3,
      latest_post_at: 1.day.ago
    )
    post1 = Post.create!(title: "Post 1", status: "published", visibility: "public", published_at: 1.day.ago, author: @admin)
    post2 = Post.create!(title: "Post 2", status: "published", visibility: "public", published_at: 2.days.ago, author: @admin)
    story.posts << [post1, post2]
    story.channels << @housing

    get channels_path

    assert_response :success
    assert_match /Housing Crisis Deepens/, response.body
    assert_match /SF&#39;s housing policies are failing/, response.body
  end

  test "index does not show archived stories" do
    story = Story.create!(
      title: "Old News Story",
      tldr: "This story is archived.",
      status: "archived",
      post_count: 2,
      latest_post_at: 30.days.ago
    )

    get channels_path

    assert_response :success
    assert_no_match /Old News Story/, response.body
  end

  test "index shows channel tags on stories" do
    story = Story.create!(
      title: "Multi-Channel Story",
      tldr: "Spans many topics.",
      status: "published",
      post_count: 2,
      latest_post_at: 1.day.ago
    )
    story.channels << @housing

    get channels_path

    assert_response :success
    assert_match /Housing/, response.body
  end

  test "index shows post count for stories" do
    story = Story.create!(
      title: "Big Story",
      tldr: "Lots of posts.",
      status: "published",
      post_count: 5,
      latest_post_at: 1.day.ago
    )

    get channels_path

    assert_response :success
    assert_match /5 posts/, response.body
  end

  test "index shows 'See all' link when story has more than 3 posts" do
    story = Story.create!(
      title: "Big Story",
      tldr: "Many posts.",
      status: "published",
      post_count: 5,
      latest_post_at: 1.day.ago
    )
    5.times do |i|
      post = Post.create!(title: "Story Post #{i}", status: "published", visibility: "public", published_at: i.days.ago, author: @admin)
      story.posts << post
    end

    get channels_path

    assert_response :success
    assert_match /See all 5 posts/, response.body
  end

  test "index does not show 'See all' link when story has 3 or fewer posts" do
    story = Story.create!(
      title: "Small Story",
      tldr: "Few posts.",
      status: "published",
      post_count: 2,
      latest_post_at: 1.day.ago
    )
    2.times do |i|
      post = Post.create!(title: "Story Post #{i}", status: "published", visibility: "public", published_at: i.days.ago, author: @admin)
      story.posts << post
    end

    get channels_path

    assert_response :success
    assert_no_match /See all/, response.body
  end

  test "index shows orphan posts not in any story" do
    orphan = Post.create!(
      title: "Standalone Essay About Nothing",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    )

    get channels_path

    assert_response :success
    assert_match /Standalone Essay About Nothing/, response.body
    assert_match /More Posts/, response.body
  end

  test "index shows empty state when no stories or posts" do
    Story.destroy_all
    Post.destroy_all

    get channels_path

    assert_response :success
    assert_match /No stories yet/, response.body
  end

  test "stories are ordered by latest_post_at" do
    older = Story.create!(title: "Older Story", tldr: "Old.", status: "published", post_count: 2, latest_post_at: 5.days.ago)
    newer = Story.create!(title: "Newer Story", tldr: "New.", status: "published", post_count: 2, latest_post_at: 1.day.ago)

    get channels_path

    assert_response :success
    newer_pos = response.body.index("Newer Story")
    older_pos = response.body.index("Older Story")
    assert newer_pos < older_pos, "Newer story should appear first"
  end
end
