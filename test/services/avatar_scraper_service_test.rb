require "test_helper"

class AvatarScraperServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    # Ensure no avatar attached
    @user.avatar.purge if @user.avatar.attached?
  end

  # ─────────────────────────────────────────────────────────
  # URL preference: LinkedIn > X
  # ─────────────────────────────────────────────────────────

  test "prefers LinkedIn over X" do
    create_linkedin_connection(profile_image_url: "https://media.linkedin.com/photo.jpg")
    create_x_connection(profile_image_url: "https://pbs.twimg.com/photo_normal.jpg")

    url = AvatarScraperService.best_avatar_url(@user)
    assert_equal "https://media.linkedin.com/photo.jpg", url
  end

  test "falls back to X when no LinkedIn" do
    create_x_connection(profile_image_url: "https://pbs.twimg.com/photo_normal.jpg")

    url = AvatarScraperService.best_avatar_url(@user)
    assert_equal "https://pbs.twimg.com/photo.jpg", url
  end

  test "returns nil when no social connections" do
    url = AvatarScraperService.best_avatar_url(@user)
    assert_nil url
  end

  test "returns nil when social connections have no profile_image_url" do
    create_x_connection(profile_image_url: nil)
    url = AvatarScraperService.best_avatar_url(@user)
    assert_nil url
  end

  test "ignores disconnected social connections" do
    conn = create_x_connection(profile_image_url: "https://pbs.twimg.com/photo_normal.jpg")
    conn.soft_disconnect!

    url = AvatarScraperService.best_avatar_url(@user)
    assert_nil url
  end

  # ─────────────────────────────────────────────────────────
  # X URL normalization: remove _normal suffix
  # ─────────────────────────────────────────────────────────

  test "removes _normal suffix from X URLs" do
    create_x_connection(profile_image_url: "https://pbs.twimg.com/profile_images/123/photo_normal.jpg")

    url = AvatarScraperService.best_avatar_url(@user)
    assert_equal "https://pbs.twimg.com/profile_images/123/photo.jpg", url
  end

  test "handles X URL without _normal suffix" do
    create_x_connection(profile_image_url: "https://pbs.twimg.com/profile_images/123/photo.jpg")

    url = AvatarScraperService.best_avatar_url(@user)
    assert_equal "https://pbs.twimg.com/profile_images/123/photo.jpg", url
  end

  # ─────────────────────────────────────────────────────────
  # Avatar attachment
  # ─────────────────────────────────────────────────────────

  test "attaches avatar from URL" do
    create_linkedin_connection(profile_image_url: "https://media.linkedin.com/photo.jpg")

    fake_io = StringIO.new("fake image data")
    fake_io.define_singleton_method(:content_type) { "image/jpeg" }

    URI.stubs(:open).returns(fake_io)

    result = AvatarScraperService.scrape_for_user(@user)

    assert result
    assert @user.avatar.attached?
    assert_equal "avatar_#{@user.id}.jpg", @user.avatar.filename.to_s
  end

  test "skips if already attached (never overwrites)" do
    # Attach a dummy avatar
    @user.avatar.attach(
      io: StringIO.new("existing avatar"),
      filename: "existing.jpg",
      content_type: "image/jpeg"
    )
    assert @user.avatar.attached?

    create_linkedin_connection(profile_image_url: "https://media.linkedin.com/photo.jpg")

    URI.expects(:open).never

    result = AvatarScraperService.scrape_for_user(@user)

    assert_not result
    assert_equal "existing.jpg", @user.avatar.filename.to_s
  end

  test "returns false when no URL available" do
    result = AvatarScraperService.scrape_for_user(@user)
    assert_not result
    assert_not @user.avatar.attached?
  end

  # ─────────────────────────────────────────────────────────
  # Error handling
  # ─────────────────────────────────────────────────────────

  test "handles download errors gracefully" do
    create_linkedin_connection(profile_image_url: "https://media.linkedin.com/photo.jpg")

    URI.stubs(:open).raises(OpenURI::HTTPError.new("404 Not Found", StringIO.new))

    result = AvatarScraperService.scrape_for_user(@user)

    assert_not result
    assert_not @user.avatar.attached?
  end

  test "handles timeout gracefully" do
    create_linkedin_connection(profile_image_url: "https://media.linkedin.com/photo.jpg")

    URI.stubs(:open).raises(Timeout::Error)

    result = AvatarScraperService.scrape_for_user(@user)

    assert_not result
    assert_not @user.avatar.attached?
  end

  private

  def create_x_connection(profile_image_url:)
    SocialConnection.create!(
      user: @user,
      provider: "x",
      uid: "x_#{SecureRandom.hex(4)}",
      username: "testuser",
      profile_image_url: profile_image_url,
      verified_at: Time.current,
      raw_data: {}
    )
  end

  def create_linkedin_connection(profile_image_url:)
    SocialConnection.create!(
      user: @user,
      provider: "linkedin",
      uid: "li_#{SecureRandom.hex(4)}",
      profile_image_url: profile_image_url,
      verified_at: Time.current,
      raw_data: {}
    )
  end
end
