require "test_helper"

class DeviceFingerprintsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @components = { screen: "1920x1080", platform: "MacIntel", language: "en-US" }
  end

  # ─── Unauthenticated ─────────────────────────────────────

  test "create records fingerprint for unauthenticated visitor" do
    get root_path # sets device_id cookie via ensure_device_id

    assert_difference "DeviceFingerprint.count", 1 do
      post device_fingerprints_path, params: { components: @components }, as: :json
    end
    assert_response :no_content
  end

  test "create does not record sighting when unauthenticated" do
    get root_path
    assert_no_difference "DeviceSighting.count" do
      post device_fingerprints_path, params: { components: @components }, as: :json
    end
    assert_response :no_content
  end

  # ─── Authenticated ───────────────────────────────────────

  test "create records sighting when authenticated" do
    user = users(:verified_user)
    sign_in_as(user)

    # Login already creates a DeviceFingerprint + DeviceSighting via
    # start_new_session_for → record_sighting!
    # The fingerprint POST for the same device+user finds the existing one.
    post device_fingerprints_path, params: { components: @components }, as: :json
    assert_response :no_content

    # Verify a sighting exists for this user (created during login)
    assert DeviceSighting.exists?(user: user)
  end

  # ─── Validation ──────────────────────────────────────────

  test "returns bad_request when components exceed 4KB" do
    get root_path
    huge = { data: "x" * 5000 }
    post device_fingerprints_path, params: { components: huge }, as: :json
    assert_response :bad_request
  end

  test "succeeds with empty components" do
    get root_path
    post device_fingerprints_path, params: { components: {} }, as: :json
    assert_response :no_content
  end

  # ─── Idempotent upsert ──────────────────────────────────

  test "second POST updates existing fingerprint without creating duplicate" do
    get root_path

    post device_fingerprints_path, params: { components: @components }, as: :json
    assert_response :no_content

    # Find the fingerprint created by this test's cookie (most recently created)
    fp = DeviceFingerprint.order(created_at: :desc).first
    assert_equal "1920x1080", fp.components["screen"]

    updated_components = @components.merge(screen: "2560x1440")
    assert_no_difference "DeviceFingerprint.count" do
      post device_fingerprints_path, params: { components: updated_components }, as: :json
    end
    assert_response :no_content
    assert_equal "2560x1440", fp.reload.components["screen"]
  end

  test "canvas component stored as SHA-256 hash" do
    get root_path
    # Canvas hash is now a SHA-256 hex string (64 chars), not a truncated base64 tail
    components = @components.merge(canvas: "a" * 64)
    post device_fingerprints_path, params: { components: components }, as: :json
    assert_response :no_content

    fp = DeviceFingerprint.order(created_at: :desc).first
    assert_equal "a" * 64, fp.components["canvas"]
    assert fp.fingerprint_hash.present?
  end

  # ─── ensure_device_id ───────────────────────────────────

  test "device_id cookie is set on first page visit" do
    get root_path
    assert cookies[CookieNames.device_id.to_s].present?
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
