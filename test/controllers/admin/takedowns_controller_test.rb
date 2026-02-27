require "test_helper"

class Admin::TakedownsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @source = content_sources(:garry_tweet)
  end

  test "index renders taken-down hashes" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/td-index.jpg",
      content_hash: "td_index_hash_001"
    )
    media.takedown!

    get admin_takedowns_path

    assert_response :success
    assert_select "td", text: /td_index_hash/
  end

  test "index works with no takedowns" do
    get admin_takedowns_path

    assert_response :success
  end

  test "destroy removes hash ban and undoes media takedown" do
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/td-destroy.jpg",
      content_hash: "td_destroy_hash_001"
    )
    media.takedown!

    th = TakedownHash.find_by!(content_hash: "td_destroy_hash_001")

    assert_difference "TakedownHash.count", -1 do
      delete admin_takedown_path(th)
    end

    assert_redirected_to admin_takedowns_path

    # Media should no longer be taken down (visible in default scope again)
    media.reload
    assert_not media.taken_down?
  end

  test "destroy requires admin" do
    th = TakedownHash.create!(content_hash: "td_auth_hash_001")

    delete session_path
    sign_in_as(users(:verified_user))

    delete admin_takedown_path(th)

    assert_response :redirect
    assert TakedownHash.exists?(id: th.id)
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
