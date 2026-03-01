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
end
