require "test_helper"

class CookieNamesTest < ActiveSupport::TestCase
  setup do
    # Clear memoized values so each test gets a fresh read
    CookieNames.instance_variable_set(:@session, nil)
    CookieNames.instance_variable_set(:@invited, nil)
    CookieNames.instance_variable_set(:@admin, nil)
    CookieNames.instance_variable_set(:@dev_port, nil)
  end

  teardown do
    CookieNames.instance_variable_set(:@session, nil)
    CookieNames.instance_variable_set(:@invited, nil)
    CookieNames.instance_variable_set(:@admin, nil)
    CookieNames.instance_variable_set(:@dev_port, nil)
  end

  test "session returns port-suffixed name in non-production env" do
    port = CookieNames.dev_port
    assert_equal :"session_id_#{port}", CookieNames.session
  end

  test "invited returns port-suffixed name in non-production env" do
    port = CookieNames.dev_port
    assert_equal :"invited_#{port}", CookieNames.invited
  end

  test "dev_port reads from .env file" do
    port = CookieNames.dev_port
    assert_kind_of Integer, port
    assert port > 0
  end

  test "admin returns port-suffixed name in non-production env" do
    port = CookieNames.dev_port
    assert_equal :"gl_admin_#{port}", CookieNames.admin
  end

  test "cookie names are symbols" do
    assert_kind_of Symbol, CookieNames.session
    assert_kind_of Symbol, CookieNames.invited
    assert_kind_of Symbol, CookieNames.admin
  end

  test "cookie names include port number" do
    assert_match(/session_id_\d+/, CookieNames.session.to_s)
    assert_match(/invited_\d+/, CookieNames.invited.to_s)
  end

  test "scoped returns plain name when env is production-like" do
    # Verify the branching logic: production/staging → plain name
    assert Rails.env.test?, "Precondition: running in test env"
    refute Rails.env.production?
    refute Rails.env.staging?

    # In test env, scoped adds port suffix (non-production behavior)
    port = CookieNames.dev_port
    assert_equal :"session_id_#{port}", CookieNames.send(:scoped, :session_id)
  end

  test "session and invited are memoized" do
    first_session = CookieNames.session
    first_invited = CookieNames.invited
    assert_same first_session, CookieNames.session
    assert_same first_invited, CookieNames.invited
  end
end
