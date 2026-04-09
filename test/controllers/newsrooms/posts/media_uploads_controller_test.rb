require "test_helper"

class Newsrooms::Posts::MediaUploadsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Media Upload Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "create uploads an image and creates media" do
    file = fixture_file_upload("test_image.png", "image/png")
    assert_difference "ContentMedia.count", 1 do
      post newsrooms_post_media_uploads_path(@newsroom, @post), params: { file: file }
    end
    assert_response :success
    body = JSON.parse(response.body)
    assert body["id"].present?
  end

  test "create rejects invalid file type" do
    file = fixture_file_upload("test.txt", "text/plain")
    post newsrooms_post_media_uploads_path(@newsroom, @post), params: { file: file }
    assert_response :unprocessable_entity
  end

  test "create requires a file" do
    post newsrooms_post_media_uploads_path(@newsroom, @post)
    assert_response :unprocessable_entity
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_media_uploads_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
