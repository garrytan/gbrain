require "test_helper"

class Admin::TakedownsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @source = content_sources(:garry_tweet)
  end

  test "index renders taken-down hashes with affected media" do
    media1 = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/td-index-1.jpg",
      content_hash: "td_index_hash_001"
    )
    media2 = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      position: 1,
      original_url: "https://example.com/td-index-2.jpg",
      content_hash: "td_index_hash_001"
    )
    media1.takedown!  # propagates to media2

    get admin_takedowns_path

    assert_response :success
    # Full hash is shown (no truncation in admin)
    assert_select "span", text: /td_index_hash_001/
    # Both affected media shown
    assert_select "td", text: media1.id.to_s
    assert_select "td", text: media2.id.to_s
    # URLs shown
    assert_select "td", text: /td-index-1\.jpg/
    assert_select "td", text: /td-index-2\.jpg/
    # Un-takedown button
    assert_select "button", text: /Un-takedown All/
  end

  test "index works with no takedowns" do
    get admin_takedowns_path

    assert_response :success
  end

  test "index renders pagination when more than 50 takedown hashes" do
    51.times do |i|
      TakedownHash.create!(content_hash: "pagination_test_hash_#{i}")
    end

    get admin_takedowns_path
    assert_response :success
    assert_select "nav.pagy"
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

    assert_redirected_to admin_takedowns_path

    # Both media should be un-taken-down
    assert_not media1.reload.taken_down?
    assert_not media2.reload.taken_down?
  end

  test "destroy requires admin" do
    th = TakedownHash.create!(content_hash: "td_auth_hash_001")

    delete session_path
    sign_in_as(users(:verified_user))

    delete admin_takedown_path(th)

    assert_response :not_found
    assert TakedownHash.exists?(id: th.id)
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
