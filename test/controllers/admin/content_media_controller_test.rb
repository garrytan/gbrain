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

    assert_response :not_found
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

  # ─────────────────────────────────────────────────────────
  # index
  # ─────────────────────────────────────────────────────────

  test "index renders successfully" do
    get admin_content_media_path
    assert_response :success
  end

  test "index filters by media_type" do
    get admin_content_media_path, params: { media_type: "youtube" }
    assert_response :success
  end

  test "index filters by status" do
    get admin_content_media_path, params: { status: "complete" }
    assert_response :success
  end

  test "index filters by search" do
    get admin_content_media_path, params: { search: "video" }
    assert_response :success
  end

  test "index requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))

    get admin_content_media_path
    assert_response :not_found
  end

  # ─────────────────────────────────────────────────────────
  # show
  # ─────────────────────────────────────────────────────────

  test "show renders successfully" do
    get admin_content_medium_path(@photo)
    assert_response :success
  end

  test "show displays media with analysis" do
    @youtube.update!(
      extracted_text: "Full transcript here",
      analysis_completed_at: Time.current,
      metadata: { "analysis" => { "summary" => "Key findings" } }
    )

    get admin_content_medium_path(@youtube)
    assert_response :success
  end

  test "show requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))

    get admin_content_medium_path(@photo)
    assert_response :not_found
  end

  # ─────────────────────────────────────────────────────────
  # edit
  # ─────────────────────────────────────────────────────────

  test "edit renders successfully" do
    get edit_admin_content_medium_path(@photo)
    assert_response :success
  end

  # ─────────────────────────────────────────────────────────
  # update
  # ─────────────────────────────────────────────────────────

  test "update saves research_instructions" do
    patch admin_content_medium_path(@youtube), params: {
      content_media: { research_instructions: "Look for budget claims" }
    }

    assert_redirected_to admin_content_medium_path(@youtube)
    assert_equal "Look for budget claims", @youtube.reload.research_instructions
  end

  test "update saves visual_description" do
    patch admin_content_medium_path(@photo), params: {
      content_media: { visual_description: "Updated description" }
    }

    assert_redirected_to admin_content_medium_path(@photo)
    assert_equal "Updated description", @photo.reload.visual_description
  end

  test "update requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))

    patch admin_content_medium_path(@photo), params: {
      content_media: { visual_description: "Hacked" }
    }
    assert_response :not_found
  end

  # ─────────────────────────────────────────────────────────
  # toggle_takedown
  # ─────────────────────────────────────────────────────────

  test "toggle_takedown takes down a normal media" do
    @photo.update!(content_hash: "toggle_td_hash_001")

    post toggle_takedown_admin_content_medium_path(@photo), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["taken_down"]
    assert @photo.reload.taken_down?
    assert TakedownHash.exists?(content_hash: "toggle_td_hash_001")
  end

  test "toggle_takedown undoes takedown on already taken-down media" do
    @photo.update!(content_hash: "toggle_td_hash_002")
    @photo.takedown!

    post toggle_takedown_admin_content_medium_path(@photo), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_not json["taken_down"]

    media = ContentMedia.unscoped.find(@photo.id)
    assert_not media.taken_down?
    assert_not TakedownHash.exists?(content_hash: "toggle_td_hash_002")
  end

  test "toggle_takedown requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))

    post toggle_takedown_admin_content_medium_path(@photo), as: :json

    assert_response :not_found
  end

  test "toggle_takedown returns sibling_ids and propagates to siblings" do
    sibling = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      original_url: "https://pbs.twimg.com/media/sibling.jpg",
      processing_status: :complete,
      content_hash: "sibling_ctrl_hash_001"
    )
    @photo.update!(content_hash: "sibling_ctrl_hash_001")

    post toggle_takedown_admin_content_medium_path(@photo), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["taken_down"]
    assert_includes json["sibling_ids"], sibling.id

    # Sibling should also be taken down
    assert ContentMedia.unscoped.find(sibling.id).taken_down?
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
