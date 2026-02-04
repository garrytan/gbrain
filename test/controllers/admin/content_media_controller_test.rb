require "test_helper"

class Admin::ContentMediaControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @source = content_sources(:garry_tweet)

    @video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      original_url: "https://video.twimg.com/ext_tw_video/123456/pu/vid/1280x720/sample.mp4",
      processing_status: :complete,
      metadata: { width: 1280, height: 720 }
    )

    @photo = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      original_url: "https://pbs.twimg.com/media/photo.jpg",
      processing_status: :complete
    )

    @youtube = ContentMedia.create!(
      content_source: @source,
      media_type: :youtube,
      original_url: "https://youtube.com/watch?v=abc123",
      processing_status: :complete
    )
  end

  test "set_thumbnail extracts frame and sets thumbnail" do
    # Stub the video to return a public_url
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")

    # Stub the service
    mock_frame = ContentMedia.new(id: 999)
    mock_frame.stubs(:display_image_url).returns("https://cdn.example.com/frame.jpg")
    VideoFrameExtractor.stubs(:extract).with(@video, 5.5).returns(mock_frame)

    post set_thumbnail_admin_content_medium_path(@video),
      params: { timestamp: 5.5 },
      as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["success"]
    assert_equal "https://cdn.example.com/frame.jpg", json["thumbnail_url"]
    assert_equal 999, json["thumbnail_id"]
  end

  test "set_thumbnail rejects non-video media" do
    post set_thumbnail_admin_content_medium_path(@photo),
      params: { timestamp: 1.0 },
      as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "Not a video", json["error"]
  end

  test "set_thumbnail rejects YouTube videos" do
    post set_thumbnail_admin_content_medium_path(@youtube),
      params: { timestamp: 1.0 },
      as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_includes json["error"], "YouTube"
  end

  test "set_thumbnail requires admin" do
    delete session_path  # Sign out
    sign_in_as(users(:verified_user))

    post set_thumbnail_admin_content_medium_path(@video),
      params: { timestamp: 1.0 },
      as: :json

    assert_response :redirect
  end

  test "set_thumbnail handles extraction errors" do
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")
    VideoFrameExtractor.stubs(:extract).raises(VideoFrameExtractor::ExtractionError.new("FFmpeg failed"))

    post set_thumbnail_admin_content_medium_path(@video),
      params: { timestamp: 1.0 },
      as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "FFmpeg failed", json["error"]
  end

  test "set_thumbnail handles generic errors" do
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")
    VideoFrameExtractor.stubs(:extract).raises(StandardError.new("Unexpected error"))

    post set_thumbnail_admin_content_medium_path(@video),
      params: { timestamp: 1.0 },
      as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "Unexpected error", json["error"]
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
