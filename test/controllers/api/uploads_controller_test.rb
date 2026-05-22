require "test_helper"

# Generic operator image upload — the host stores a chat-attached image
# and gets back a stable GL URL. Same per-key auth as the confirm surface.
class Api::UploadsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @write_key = ApiKey.create_for_user!(@admin, name: "upload write",
      scopes: "change_sets:read change_sets:write")
    @read_key = ApiKey.create_for_user!(@admin, name: "upload read", scopes: "change_sets:read")
  end

  def bearer(tok) = { "Authorization" => "Bearer #{tok}" }
  def png = fixture_file_upload("test_image.png", "image/png")

  test "upload with no token is 401" do
    post api_uploads_path, params: { file: png }
    assert_response :unauthorized
  end

  test "a read-only key cannot upload (write scope enforced)" do
    post api_uploads_path, params: { file: png }, headers: bearer(@read_key.raw_token)
    assert_response :forbidden
  end

  test "a write key uploads and gets a durable stored GL URL back" do
    assert_difference -> { ActiveStorage::Blob.count }, 1 do
      post api_uploads_path, params: { file: png }, headers: bearer(@write_key.raw_token)
    end
    assert_response :success

    url = JSON.parse(response.body)["url"]
    # Durable: an ActiveStorage blob on S3/CDN — NOT ephemeral public/ disk.
    assert_match(%r{\Ahttps?://|\A/}, url)
    assert_equal "image/png", ActiveStorage::Blob.last.content_type
  end

  test "a missing file is a 422, not a 500" do
    post api_uploads_path, headers: bearer(@write_key.raw_token)
    assert_response :unprocessable_entity
    assert_match(/file is required/, JSON.parse(response.body)["message"])
  end
end
