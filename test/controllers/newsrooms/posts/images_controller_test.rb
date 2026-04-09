require "test_helper"

class Newsrooms::Posts::ImagesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Images Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      structured_content: { "body" => "Some body to anchor concepts." })
  end

  test "create enqueues image generation jobs" do
    assert_enqueued_with(job: GenerateImageJob) do
      post newsrooms_post_images_path(@newsroom, @post), params: { concept: "a sunset over the bay" }
    end
    assert_response :success
    body = JSON.parse(response.body)
    assert body["media_id"].present?
    assert body["caption_cache_key"].present?
  end

  test "create rejects blank concept" do
    post newsrooms_post_images_path(@newsroom, @post), params: { concept: "  " }
    assert_response :unprocessable_entity
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_images_path(@newsroom, @post), params: { concept: "x" }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
