require "test_helper"

class UserAvatarScrapableTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @user.avatar.purge if @user.avatar.attached?
  end

  test "includes user with social connection profile_image_url and no avatar" do
    SocialConnection.create!(
      user: @user, provider: "x", uid: "scrapable_1",
      profile_image_url: "https://pbs.twimg.com/photo.jpg",
      verified_at: Time.current, raw_data: {}
    )

    assert_includes User.avatar_scrapable, @user
  end

  test "excludes user who already has an avatar" do
    @user.avatar.attach(
      io: StringIO.new("img"), filename: "test.jpg", content_type: "image/jpeg"
    )
    SocialConnection.create!(
      user: @user, provider: "x", uid: "has_avatar_1",
      profile_image_url: "https://pbs.twimg.com/photo.jpg",
      verified_at: Time.current, raw_data: {}
    )

    assert_not_includes User.avatar_scrapable, @user
  end

  test "excludes user with no social connections" do
    assert_not_includes User.avatar_scrapable, @user
  end

  test "excludes user with social connection but no profile_image_url" do
    SocialConnection.create!(
      user: @user, provider: "x", uid: "no_img_1",
      profile_image_url: nil,
      verified_at: Time.current, raw_data: {}
    )

    assert_not_includes User.avatar_scrapable, @user
  end

  test "excludes user with blank profile_image_url" do
    SocialConnection.create!(
      user: @user, provider: "x", uid: "blank_img_1",
      profile_image_url: "",
      verified_at: Time.current, raw_data: {}
    )

    assert_not_includes User.avatar_scrapable, @user
  end

  test "excludes user with only disconnected social connections" do
    conn = SocialConnection.create!(
      user: @user, provider: "x", uid: "disconnected_1",
      profile_image_url: "https://pbs.twimg.com/photo.jpg",
      verified_at: Time.current, raw_data: {}
    )
    conn.soft_disconnect!

    assert_not_includes User.avatar_scrapable, @user
  end
end
