require "test_helper"

class OgImagesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @post = posts(:published_post)
  end

  test "redirects to CDN URL for post with featured image" do
    Post.any_instance.stubs(:featured_content_media).returns(stub(og_url: "https://cdn.example.com/og-image.jpg"))

    get og_image_url(id: @post.id)

    assert_response :moved_permanently
    assert_redirected_to "https://cdn.example.com/og-image.jpg"
  end

  test "redirects to outlet OG image when post has no featured image" do
    Post.any_instance.stubs(:featured_content_media).returns(nil)

    get og_image_url(id: @post.id)

    assert_response :moved_permanently
    # Falls back to the post's outlet OG image. Fixture post is GL.
    assert_match %r{garrys_list/images/og}, response.location
  end

  test "redirects to GL OG image for non-existent post" do
    get "/og/999999.jpg"

    assert_response :moved_permanently
    # On RecordNotFound, falls back to GarrysList's OG image.
    assert_match %r{garrys_list/images/og}, response.location
  end
end
