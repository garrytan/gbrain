require "test_helper"

class TweetAuthorAvatarServiceTest < ActiveSupport::TestCase
  setup do
    @content_source = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/111",
      raw_content: "Test tweet",
      metadata: {
        "tweet_id" => "111",
        "author_username" => "testuser",
        "author_name" => "Test User",
        "author_profile_image_url" => "https://pbs.twimg.com/profile_images/123/photo_normal.jpg"
      }
    )

    @fake_io = StringIO.new("fake-image-data")
    @fake_io.define_singleton_method(:content_type) { "image/jpeg" }

    @fake_blob = OpenStruct.new(key: "author_avatars/testuser.jpg")
  end

  test "downloads avatar and stores CDN URL in metadata" do
    URI.stubs(:open).returns(@fake_io)
    ActiveStorage::Blob.stubs(:create_and_upload!).returns(@fake_blob)
    CdnUrlService.stubs(:url).with("author_avatars/testuser.jpg").returns("https://cdn.example.com/author_avatars/testuser.jpg")

    result = TweetAuthorAvatarService.download_and_store(
      username: "testuser",
      url: "https://pbs.twimg.com/profile_images/123/photo_normal.jpg",
      content_source: @content_source
    )

    assert_equal "https://cdn.example.com/author_avatars/testuser.jpg", result
    @content_source.reload
    assert_equal "https://cdn.example.com/author_avatars/testuser.jpg", @content_source.metadata["author_avatar_cdn_url"]
  end

  test "replaces _normal with _bigger suffix for retina quality" do
    URI.expects(:open)
       .with("https://pbs.twimg.com/profile_images/123/photo_bigger.jpg", has_entries(open_timeout: 10))
       .returns(@fake_io)

    ActiveStorage::Blob.stubs(:create_and_upload!).returns(@fake_blob)
    CdnUrlService.stubs(:url).returns("https://cdn.example.com/author_avatars/testuser.jpg")

    TweetAuthorAvatarService.download_and_store(
      username: "testuser",
      url: "https://pbs.twimg.com/profile_images/123/photo_normal.jpg",
      content_source: @content_source
    )
  end

  test "uploads to S3 with deterministic key based on username" do
    URI.stubs(:open).returns(@fake_io)
    CdnUrlService.stubs(:url).returns("https://cdn.example.com/author_avatars/testuser.jpg")

    ActiveStorage::Blob.expects(:create_and_upload!)
      .with(has_entries(key: "author_avatars/testuser.jpg", filename: "testuser.jpg"))
      .returns(@fake_blob)

    TweetAuthorAvatarService.download_and_store(
      username: "testuser",
      url: "https://pbs.twimg.com/profile_images/123/photo_normal.jpg",
      content_source: @content_source
    )
  end

  test "dedup skips download when CDN URL already exists for username" do
    ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/222",
      raw_content: "Another tweet",
      metadata: {
        "tweet_id" => "222",
        "author_username" => "testuser",
        "author_avatar_cdn_url" => "https://cdn.example.com/author_avatars/testuser.jpg"
      }
    )

    URI.expects(:open).never

    result = TweetAuthorAvatarService.download_and_store(
      username: "testuser",
      url: "https://pbs.twimg.com/profile_images/123/photo_normal.jpg",
      content_source: @content_source
    )

    assert_equal "https://cdn.example.com/author_avatars/testuser.jpg", result
    @content_source.reload
    assert_equal "https://cdn.example.com/author_avatars/testuser.jpg", @content_source.metadata["author_avatar_cdn_url"]
  end

  test "returns nil on download failure" do
    URI.stubs(:open).raises(OpenURI::HTTPError.new("404 Not Found", StringIO.new))

    result = TweetAuthorAvatarService.download_and_store(
      username: "testuser",
      url: "https://pbs.twimg.com/profile_images/123/photo_normal.jpg",
      content_source: @content_source
    )

    assert_nil result
  end

  test "returns nil for blank username or url" do
    assert_nil TweetAuthorAvatarService.download_and_store(username: nil, url: "http://example.com/img.jpg", content_source: @content_source)
    assert_nil TweetAuthorAvatarService.download_and_store(username: "test", url: nil, content_source: @content_source)
    assert_nil TweetAuthorAvatarService.download_and_store(username: "", url: "", content_source: @content_source)
  end

  test "handles timeout gracefully" do
    URI.stubs(:open).raises(Timeout::Error)

    result = TweetAuthorAvatarService.download_and_store(
      username: "testuser",
      url: "https://pbs.twimg.com/profile_images/123/photo_normal.jpg",
      content_source: @content_source
    )

    assert_nil result
  end
end
