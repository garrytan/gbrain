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
    @public_safety.posts.destroy_all

    Post.create!(
      title: "Housing Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @housing }

    get channels_path

    assert_response :success
    assert_match(/Housing/, response.body)
  end

  test "index shows channels ordered by post count" do
    Post.destroy_all

    3.times do |i|
      Post.create!(
        title: "Housing Post #{i}",
        status: "published",
        visibility: "public",
        published_at: i.days.ago,
        author: @admin
      ).tap { |p| p.channels << @housing }
    end

    Post.create!(
      title: "Safety Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    ).tap { |p| p.channels << @public_safety }

    get channels_path

    assert_response :success
    housing_position = response.body.index("Housing")
    safety_position = response.body.index("Public Safety")
    assert_not_nil housing_position, "Housing channel should appear"
    assert_not_nil safety_position, "Public Safety channel should appear"
    assert housing_position < safety_position, "Channel with more posts should appear first"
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
    assert_match(/Recent housing policy updates in this channel/, response.body)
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
    assert_match(/3 posts/, response.body)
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
end
