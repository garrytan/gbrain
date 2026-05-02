require "test_helper"

class Newsrooms::Posts::FeaturedMediaControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post, @media = create_post_with_media
  end

  # Regression: the show page used to display only the current image with no
  # picker — users couldn't change the featured image from the newsroom UI.
  # The picker now renders a button_to PATCH for each displayable image in the
  # post's content bundle.
  test "show renders a picker button for each available bundle image" do
    get newsrooms_post_featured_media_path(@newsroom, @post)
    assert_response :success
    # button_to produces a form posting media_id and _method=patch
    assert_select "form input[name='media_id'][value=?]", @media.id.to_s
    assert_select "form input[name='_method'][value='patch']"
  end

  test "show renders empty-state copy when post has no content bundle" do
    bundleless = Post.create!(title: "No Bundle", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
    get newsrooms_post_featured_media_path(@newsroom, bundleless)
    assert_response :success
    assert_match(/no content bundle/i, response.body)
  end

  test "update sets the featured media" do
    patch newsrooms_post_featured_media_path(@newsroom, @post), params: { media_id: @media.id }, as: :json
    assert_response :success
    assert_equal @media.id, @post.reload.featured_content_media_id
  end

  test "update saves caption and source url alongside media_id (unified picker form)" do
    patch newsrooms_post_featured_media_path(@newsroom, @post), params: {
      media_id: @media.id,
      post: {
        image_caption: "Photo by Jane Doe",
        featured_image_source_url: "https://example.com/photo"
      }
    }
    assert_response :redirect
    @post.reload
    assert_equal @media.id, @post.featured_content_media_id
    assert_equal "Photo by Jane Doe", @post.image_caption
    assert_equal "https://example.com/photo", @post.featured_image_source_url
  end

  test "update without media_id only saves caption + source url (no caption job)" do
    @post.update!(featured_content_media: @media)
    assert_no_enqueued_jobs only: GenerateCaptionJob do
      patch newsrooms_post_featured_media_path(@newsroom, @post), params: {
        post: { image_caption: "Edit only" }
      }
    end
    assert_response :redirect
    assert_equal "Edit only", @post.reload.image_caption
  end

  test "update returns 404 for missing media" do
    patch newsrooms_post_featured_media_path(@newsroom, @post), params: { media_id: 999_999_999 }, as: :json
    assert_response :not_found
  end

  test "update html branch redirects with alert when media not found" do
    patch newsrooms_post_featured_media_path(@newsroom, @post), params: { media_id: 999_999_999 }
    assert_redirected_to newsrooms_post_featured_media_path(@newsroom, @post)
    assert_match(/not found/i, flash[:alert].to_s)
  end

  test "update with no media_id and no post params is a noop redirect (no caption job)" do
    @post.update!(featured_content_media: @media, image_caption: "Original")
    assert_no_enqueued_jobs only: GenerateCaptionJob do
      patch newsrooms_post_featured_media_path(@newsroom, @post)
    end
    assert_redirected_to newsrooms_post_featured_media_path(@newsroom, @post)
    @post.reload
    assert_equal @media.id, @post.featured_content_media_id, "media should not change"
    assert_equal "Original", @post.image_caption, "caption should not change"
  end

  # Regression: optimistic locking on Post must round-trip through the form so
  # concurrent edits raise StaleObjectError instead of silently overwriting.
  # The earlier rewrite of show.html.erb dropped form.hidden_field :lock_version;
  # this test catches the form re-emitting the field and the controller respecting
  # the submitted version.
  test "update raises StaleObjectError (rescued) when lock_version is stale" do
    @post.update!(image_caption: "First")
    stale_version = @post.lock_version

    # Simulate a concurrent edit bumping lock_version on the server.
    @post.update!(image_caption: "Concurrent edit")

    patch newsrooms_post_featured_media_path(@newsroom, @post), params: {
      post: { image_caption: "My edit", lock_version: stale_version }
    }
    assert_response :redirect
    assert_match(/someone else updated/i, flash[:alert].to_s)
    # Concurrent edit should NOT be overwritten.
    assert_equal "Concurrent edit", @post.reload.image_caption
  end

  test "show form includes hidden lock_version field" do
    get newsrooms_post_featured_media_path(@newsroom, @post)
    assert_response :success
    assert_select "form input[name='post[lock_version]'][value=?]", @post.lock_version.to_s
  end

  test "show with bundle but zero displayable media renders empty-state copy" do
    # Bundle with a single video that has no thumbnail and no preview_image_url.
    # displayable_as_image? returns false, so @available_media is empty.
    source = ContentSource.create!(
      source_type: :article,
      source_url: "https://example.com/#{SecureRandom.hex(4)}",
      title: "Source w/ undisplayable video",
      crawl_status: :crawl_complete
    )
    source.content_media.create!(
      media_type: :video,
      processing_status: :complete,
      metadata: {}
    )
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      completeness_status: :bundle_complete
    )
    bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)
    bare_post = Post.create!(title: "No Displayable", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      content_bundle: bundle)

    get newsrooms_post_featured_media_path(@newsroom, bare_post)
    assert_response :success
    assert_match(/no images found/i, response.body)
  end

  test "destroy clears the featured media" do
    @post.update!(featured_content_media: @media)
    delete newsrooms_post_featured_media_path(@newsroom, @post)
    assert_response :redirect
    assert_nil @post.reload.featured_content_media_id
  end

  test "requires auth" do
    delete session_path
    patch newsrooms_post_featured_media_path(@newsroom, @post), params: { media_id: @media.id }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def create_post_with_media
    source = ContentSource.create!(
      source_type: :article,
      source_url: "https://example.com/#{SecureRandom.hex(4)}",
      title: "Source",
      crawl_status: :crawl_complete
    )
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      completeness_status: :bundle_complete
    )
    bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "width" => 800, "height" => 600 }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.png")),
      filename: "test_image.png",
      content_type: "image/png"
    )
    post = Post.create!(title: "FM Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      content_bundle: bundle)
    [post, media]
  end
end
