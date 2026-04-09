require "test_helper"

class Newsrooms::Posts::FeaturedMediaControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post, @media = create_post_with_media
  end

  test "update sets the featured media" do
    patch newsrooms_post_featured_media_path(@newsroom, @post), params: { media_id: @media.id }, as: :json
    assert_response :success
    assert_equal @media.id, @post.reload.featured_content_media_id
  end

  test "update returns 404 for missing media" do
    patch newsrooms_post_featured_media_path(@newsroom, @post), params: { media_id: 999_999_999 }, as: :json
    assert_response :not_found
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
