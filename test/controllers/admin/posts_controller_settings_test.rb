require "test_helper"

class Admin::PostsControllerSettingsTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @old_post = Post.create!(
      title: "Old Post Admin",
      status: "draft",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )

    @new_post = Post.create!(
      title: "New Post Admin",
      status: "draft",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  # ─────────────────────────────────────────────────────────
  # Revision Instructions tests
  # ─────────────────────────────────────────────────────────

  test "save_revision stores revision instructions as plain text" do
    patch save_revision_admin_post_path(@new_post), params: {
      user_prompt: "Fix the author name\nhttps://x.com/garrytan/status/123\nMake tone measured"
    }

    assert_response :redirect
    @new_post.reload

    assert_equal "Fix the author name\nhttps://x.com/garrytan/status/123\nMake tone measured", @new_post.user_prompt
  end

  test "save_revision can clear instructions" do
    @new_post.update!(user_prompt: "Some old instructions")

    patch save_revision_admin_post_path(@new_post), params: {
      user_prompt: ""
    }

    @new_post.reload
    assert_equal "", @new_post.user_prompt
  end

  test "save_revision preserves existing instructions when updated" do
    @new_post.update!(user_prompt: "Original instruction")

    patch save_revision_admin_post_path(@new_post), params: {
      user_prompt: "Original instruction\nNew instruction added"
    }

    @new_post.reload
    assert_equal "Original instruction\nNew instruction added", @new_post.user_prompt
  end

  test "extract_urls_from_instructions extracts URLs from text" do
    @new_post.update!(user_prompt: "Fix this https://x.com/garrytan/status/123 and check https://example.com/article")

    urls = @new_post.extract_urls_from_instructions

    assert_equal 2, urls.length
    assert_includes urls, "https://x.com/garrytan/status/123"
    assert_includes urls, "https://example.com/article"
  end

  test "regenerate saves revision instructions before enqueueing job" do
    post_with_bundle = create_post_with_bundle("Regen With Instructions", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle), params: {
        user_prompt: "New instructions for regen"
      }
    end

    post_with_bundle.reload
    assert_equal "New instructions for regen", post_with_bundle.user_prompt
  end

  test "reingest saves revision instructions before enqueueing job" do
    post_with_bundle = create_post_with_bundle("Reingest With Instructions", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle), params: {
        user_prompt: "New instructions for reingest"
      }
    end

    post_with_bundle.reload
    assert_equal "New instructions for reingest", post_with_bundle.user_prompt
  end

  # ─────────────────────────────────────────────────────────
  # Channel update tests
  # ─────────────────────────────────────────────────────────

  test "update saves channel_ids" do
    housing = channels(:housing)
    public_safety = channels(:public_safety)

    patch admin_post_path(@new_post), params: {
      post: { title: @new_post.title, channel_ids: [housing.id, public_safety.id] }
    }

    assert_redirected_to edit_admin_post_path(@new_post)
    @new_post.reload
    assert_includes @new_post.channel_ids, housing.id
    assert_includes @new_post.channel_ids, public_safety.id
  end

  test "update clears channel_ids when empty array sent" do
    housing = channels(:housing)
    @new_post.channels << housing

    patch admin_post_path(@new_post), params: {
      post: { title: @new_post.title, channel_ids: [""] }
    }

    assert_redirected_to edit_admin_post_path(@new_post)
    @new_post.reload
    assert_empty @new_post.channels
  end

  test "update preserves channels when channel_ids not in params" do
    housing = channels(:housing)
    @new_post.channels << housing

    patch admin_post_path(@new_post), params: {
      post: { title: @new_post.title }
    }

    assert_redirected_to edit_admin_post_path(@new_post)
    @new_post.reload
    # Channels should remain since channel_ids wasn't submitted
    assert_includes @new_post.channel_ids, housing.id
  end

  test "edit page renders channel selects with form attribute" do
    get edit_admin_post_path(@new_post)

    assert_response :success
    # Channel selects should have form="post-form" to be submitted with the form
    assert_select "select[name='post[channel_ids][]'][form='post-form']"
  end

  # ─────────────────────────────────────────────────────────
  # Layout tests — admin pages must use admin layout, never public navbar
  # ─────────────────────────────────────────────────────────

  test "index uses admin layout with sidebar, not public navbar" do
    get admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Index should have admin sidebar"
    assert_no_match %r{<nav.*Feed.*Issues.*Your Political AI}m, response.body, "Index should NOT have public navbar"
  end

  test "pending uses admin layout with sidebar, not public navbar" do
    get pending_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Pending should have admin sidebar"
    assert_no_match %r{<nav.*Feed.*Issues.*Your Political AI}m, response.body, "Pending should NOT have public navbar"
  end

  test "archived uses admin layout with sidebar" do
    get archived_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Archived should have admin sidebar"
  end

  test "rejected uses admin layout with sidebar" do
    get rejected_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Rejected should have admin sidebar"
  end

  test "generating_failed uses admin layout with sidebar" do
    get generating_failed_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Generating/Failed should have admin sidebar"
  end

  test "edit uses post_editor layout with top bar, not admin sidebar" do
    get edit_admin_post_path(@new_post)
    assert_response :success
    assert_match "editor-topbar", response.body, "Edit should have editor top bar"
    assert_no_match "admin-sidebar", response.body, "Edit should NOT have admin sidebar"
  end

  test "edit top bar has back link to posts list" do
    get edit_admin_post_path(@new_post)
    assert_response :success
    assert_match admin_posts_path, response.body, "Edit top bar should link back to posts list"
  end

  test "editor layout uses flex not position fixed or 100vh (iOS Safari fix)" do
    get edit_admin_post_path(@new_post)
    assert_response :success
    # 100vh creates dual-scroll on iOS Safari
    assert_no_match(/\.editor-layout-wrap\s*\{[^}]*100vh/, response.body,
      "editor-layout-wrap must NOT use 100vh (breaks iOS Safari)")
    # position:fixed breaks iOS Safari touch target cache after DOM mutations
    assert_no_match(/\.editor-layout-wrap\s*\{[^}]*position:\s*fixed/, response.body,
      "editor-layout-wrap must NOT use position:fixed (breaks iOS Safari touch events)")
    # Flex layout: editor-app is the flex container, layout-wrap fills remaining space
    assert_match(/\.editor-app\s*\{[^}]*display:\s*flex/, response.body,
      "editor-app must use display:flex")
    assert_match(/\.editor-layout-wrap\s*\{[^}]*flex:\s*1/, response.body,
      "editor-layout-wrap must use flex:1")
  end

  # ─────────────────────────────────────────────────────────
  # Access control tests
  # ─────────────────────────────────────────────────────────

  test "non-admin cannot access admin posts index" do
    sign_out_and_sign_in_as(users(:verified_user))

    get admin_posts_path
    assert_response :redirect
  end

  test "non-admin cannot regenerate" do
    sign_out_and_sign_in_as(users(:verified_user))
    post_with_bundle = create_post_with_bundle("No Access Regen")

    assert_no_enqueued_jobs(only: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle)
    end
    assert_response :redirect
  end

  test "non-admin cannot reingest" do
    sign_out_and_sign_in_as(users(:verified_user))
    post_with_bundle = create_post_with_bundle("No Access Reingest")

    assert_no_enqueued_jobs(only: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle)
    end
    assert_response :redirect
  end

  test "non-admin cannot access generation_status" do
    sign_out_and_sign_in_as(users(:verified_user))

    get generation_status_admin_post_path(@new_post), as: :json
    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # Media Upload tests
  # ─────────────────────────────────────────────────────────

  test "upload_media requires authentication" do
    delete session_path  # Sign out

    post upload_media_admin_post_path(@new_post),
      params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
      headers: { "Accept" => "application/json" }

    assert_response :redirect
  end

  test "upload_media creates content_source and content_media" do
    # Note: don't use as: :json with file uploads - multipart form data is needed
    post upload_media_admin_post_path(@new_post),
      params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
      headers: { "Accept" => "application/json" }

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?
    assert json["url"].present? || json["processing_status"].present?

    # Check the ContentSource was created correctly
    media = ContentMedia.find(json["id"])
    assert_equal "uploaded_image", media.content_source.source_type
  end

  test "upload_media creates bundle for manual post without bundle" do
    assert_nil @new_post.content_bundle

    assert_difference "ContentBundle.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    @new_post.reload
    assert_not_nil @new_post.content_bundle
  end

  test "upload_media adds to existing bundle" do
    post_with_bundle = create_post_with_bundle("Upload Test Post")
    bundle = post_with_bundle.content_bundle
    original_item_count = bundle.content_bundle_items.count

    assert_difference "bundle.content_bundle_items.count", 1 do
      post upload_media_admin_post_path(post_with_bundle),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    item = bundle.content_bundle_items.last
    assert_equal "uploaded_image", item.role
    assert_equal "uploaded_image", item.content_source.source_type
  end

  test "upload_media rejects missing file" do
    post upload_media_admin_post_path(@new_post), headers: { "Accept" => "application/json" }

    assert_response :unprocessable_entity
    assert_includes JSON.parse(response.body)["error"], "No file provided"
  end

  test "upload_media enqueues ProcessUploadedMediaJob" do
    assert_enqueued_with(job: ProcessUploadedMediaJob) do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
  end

  test "media_status returns processing status" do
    # Create a content source and media
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :processing_ocr,
      metadata: { "width" => 100, "height" => 100 }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    get media_status_admin_post_path(@new_post, media_id: media.id), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal media.id, json["id"]
    assert_equal "processing_ocr", json["processing_status"]
    assert_equal 100, json["width"]
    assert_equal 100, json["height"]
  end

  test "media_status returns complete status with extracted_text" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      extracted_text: "Sample OCR text from the image",
      metadata: { "width" => 200, "height" => 150 }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    get media_status_admin_post_path(@new_post, media_id: media.id), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "complete", json["processing_status"]
    assert_includes json["extracted_text"], "Sample OCR text"
  end

  test "non-admin cannot upload_media" do
    sign_out_and_sign_in_as(users(:verified_user))

    assert_no_difference ["ContentSource.count", "ContentMedia.count"] do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :redirect
  end

  test "set_featured_media sets featured_content_media FK" do
    # Create a content source and media with attached file
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    assert_nil @new_post.featured_content_media_id

    # Set as featured media
    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    # Verify the FK was set
    @new_post.reload
    assert_equal media.id, @new_post.featured_content_media_id
    assert_equal media.id, @new_post.structured_content["featured_media_id"]
  end

  test "set_featured_media allows changing to different image" do
    # Create two media items
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )

    media1 = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media1.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test1.jpg",
      content_type: "image/jpeg"
    )

    media2 = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media2.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test2.jpg",
      content_type: "image/jpeg"
    )

    # Set first image as featured
    post set_featured_media_admin_post_path(@new_post, media_id: media1.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal media1.id, @new_post.featured_content_media_id

    # Change to second image
    post set_featured_media_admin_post_path(@new_post, media_id: media2.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal media2.id, @new_post.featured_content_media_id
  end

  test "set_featured_media handles clicking same image twice" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Set as featured twice - should not error
    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal media.id, @new_post.featured_content_media_id
  end

  test "set_featured_media JSON returns success" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    post set_featured_media_admin_post_path(@new_post),
      params: { media_id: media.id },
      as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["success"]
    assert_equal media.id, json["media_id"]

    @new_post.reload
    assert_equal media.id, @new_post.featured_content_media_id
  end

  test "set_featured_media JSON rejects non-displayable media" do
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://twitter.com/test/status/456",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete
    )

    post set_featured_media_admin_post_path(@new_post),
      params: { media_id: media.id },
      as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert json["error"].present?
  end

  test "set_featured_media rejects non-displayable media" do
    # Create a video without thumbnail
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://twitter.com/test/status/123",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete
    )

    # Try to set as featured - should fail
    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    # Verify the FK was NOT set
    @new_post.reload
    assert_nil @new_post.featured_content_media_id
  end

  # ─────────────────────────────────────────────────────────
  # Video Upload tests
  # ─────────────────────────────────────────────────────────

  test "upload_media accepts video/mp4" do
    assert_difference "ContentMedia.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "video/mp4") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?

    media = ContentMedia.find(json["id"])
    assert_equal "video", media.media_type
  end

  test "upload_media accepts video/quicktime" do
    assert_difference "ContentMedia.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "video/quicktime") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    media = ContentMedia.find(JSON.parse(response.body)["id"])
    assert_equal "video", media.media_type
  end

  test "upload_media rejects unsupported video type" do
    assert_no_difference "ContentMedia.count" do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "video/x-flv") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :unprocessable_entity
  end

  test "media_status returns thumbnail_url and media_type for video" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )

    # Create thumbnail
    thumbnail = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    thumbnail.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "thumb.jpg",
      content_type: "image/jpeg"
    )

    # Create video with thumbnail
    video_media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete,
      thumbnail: thumbnail
    )
    video_media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "video.mp4",
      content_type: "video/mp4"
    )

    get media_status_admin_post_path(@new_post, media_id: video_media.id), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "video", json["media_type"]
    assert json["thumbnail_url"].present?, "Should include thumbnail_url for video"
    assert json["url"].present?, "Should include url for video"
  end

  test "set_featured_media allows video with thumbnail" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )

    # Create thumbnail
    thumbnail = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    thumbnail.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "thumb.jpg",
      content_type: "image/jpeg"
    )

    # Create video with thumbnail (displayable_as_image? returns true)
    video_media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete,
      thumbnail: thumbnail
    )

    post set_featured_media_admin_post_path(@new_post, media_id: video_media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal video_media.id, @new_post.featured_content_media_id
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def sign_out_and_sign_in_as(user)
    delete session_path
    sign_in_as(user)
  end

  def create_post_with_bundle(title, generation_status: "generated")
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => SecureRandom.hex(8) }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    Post.create!(
      title: title,
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: bundle,
      generation_status: generation_status
    )
  end
end
