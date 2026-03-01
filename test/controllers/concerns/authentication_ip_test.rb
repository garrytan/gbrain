require "test_helper"

class AuthenticationIpTest < ActionDispatch::IntegrationTest
  setup { @user = users(:regular_user) }

  test "real_client_ip prefers Fly-Client-IP header over remote_ip" do
    post session_path,
      params: { email_address: @user.email_address, password: "password" },
      headers: { "Fly-Client-IP" => "203.0.113.42" }

    session_record = @user.sessions.order(created_at: :desc).first
    assert_equal "203.0.113.42", session_record.ip_address
  end

  test "real_client_ip falls back to remote_ip when Fly-Client-IP absent" do
    post session_path,
      params: { email_address: @user.email_address, password: "password" }

    session_record = @user.sessions.order(created_at: :desc).first
    assert session_record.ip_address.present?, "IP address should be set even without Fly-Client-IP"
    assert_not_equal "203.0.113.42", session_record.ip_address
  end

  test "login creates a LoginEvent with IP and GeoIP data" do
    GeoipService.stubs(:lookup).returns({ latitude: 37.386, longitude: -122.084, city: "Mountain View", country: "US" })

    assert_difference "LoginEvent.count", 1 do
      post session_path,
        params: { email_address: @user.email_address, password: "password" },
        headers: { "Fly-Client-IP" => "8.8.8.8", "User-Agent" => "Mozilla/5.0 (Macintosh) Chrome/120" }
    end

    event = @user.login_events.order(created_at: :desc).first
    assert_equal "8.8.8.8", event.ip_address
    assert_in_delta 37.386, event.latitude.to_f, 0.001
    assert_in_delta(-122.084, event.longitude.to_f, 0.001)
    assert_equal "Mountain View", event.city
    assert_equal "US", event.country
    assert_equal "Mozilla/5.0 (Macintosh) Chrome/120", event.user_agent
  end

  test "LoginEvent created even when GeoIP returns nil" do
    GeoipService.stubs(:lookup).returns(nil)

    assert_difference "LoginEvent.count", 1 do
      post session_path,
        params: { email_address: @user.email_address, password: "password" },
        headers: { "Fly-Client-IP" => "192.168.1.1" }
    end

    event = @user.login_events.order(created_at: :desc).first
    assert_equal "192.168.1.1", event.ip_address
    assert_nil event.latitude
    assert_nil event.city
  end

  test "LoginEvent failure does not break login" do
    GeoipService.stubs(:lookup).returns(nil)
    LoginEvent.stubs(:create!).raises(StandardError, "DB write failed")

    assert_nothing_raised do
      post session_path,
        params: { email_address: @user.email_address, password: "password" },
        headers: { "Fly-Client-IP" => "8.8.8.8" }
    end

    assert_response :redirect
    assert @user.sessions.order(created_at: :desc).first.present?, "Session should still be created"
  end
end
