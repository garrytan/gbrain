require "test_helper"

class Admin::TakedownsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @source = content_sources(:garry_tweet)
  end

  test "destroy removes hash ban and undoes takedown on all siblings" do
    media1 = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/td-destroy-1.jpg",
      content_hash: "td_destroy_hash_001"
    )
    media2 = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/td-destroy-2.jpg",
      content_hash: "td_destroy_hash_001"
    )
    media1.takedown!  # propagates to media2

    th = TakedownHash.find_by!(content_hash: "td_destroy_hash_001")

    assert_difference "TakedownHash.count", -1 do
      delete admin_takedown_path(th)
    end

    assert_redirected_to admin_blocks_path

    # Both media should be un-taken-down
    assert_not media1.reload.taken_down?
    assert_not media2.reload.taken_down?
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
