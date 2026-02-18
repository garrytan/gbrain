require "test_helper"

class StoriesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @story = stories(:wealth_tax)
  end

  test "show returns success for published story" do
    get story_path(@story)
    assert_response :success
  end

  test "show displays story title and tldr" do
    get story_path(@story)
    assert_select "h1", text: @story.title
    assert_match /proposed wealth tax/, response.body
  end

  test "show displays channel tags" do
    @story.channels << channels(:housing) unless @story.channels.include?(channels(:housing))

    get story_path(@story)
    assert_response :success
    assert_match /Housing/, response.body
  end

  test "show displays posts in the story" do
    post = Post.create!(
      title: "Wealth Tax Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: users(:admin_user)
    )
    @story.posts << post

    get story_path(@story)
    assert_response :success
    assert_match /Wealth Tax Post/, response.body
  end

  test "show returns 404 for archived story" do
    @story.update!(status: "archived")
    get story_path(@story)
    assert_response :not_found
  end

  test "show has back link to channels" do
    get story_path(@story)
    assert_select "a[href=?]", channels_path
  end
end
