require "test_helper"

class Newsrooms::Posts::RenderedMediaControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post, @media = create_post_with_media
  end

  test "show renders the source_media partial" do
    get newsrooms_post_rendered_medium_path(@newsroom, @post, @media)
    assert_response :success
  end

  test "show 404s when post has no bundle" do
    bare = Post.create!(title: "Bare", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
    get newsrooms_post_rendered_medium_path(@newsroom, bare, @media)
    assert_response :not_found
  end

  test "show 404s when media is unrelated to bundle" do
    other_source = ContentSource.create!(source_type: :article,
      source_url: "https://other.example/#{SecureRandom.hex(4)}",
      title: "Other", crawl_status: :crawl_complete)
    other_media = other_source.content_media.create!(media_type: :photo, processing_status: :complete)
    get newsrooms_post_rendered_medium_path(@newsroom, @post, other_media)
    assert_response :not_found
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_rendered_medium_path(@newsroom, @post, @media)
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
    media = source.content_media.create!(media_type: :photo, processing_status: :complete)
    post = Post.create!(title: "RM Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      content_bundle: bundle)
    [post, media]
  end
end
