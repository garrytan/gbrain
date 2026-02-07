require "test_helper"

class PagesControllerPrelaunchTest < ActionDispatch::IntegrationTest
  setup do
    # Ensure clean state - disable prelaunch mode at start of each test
    Rails.application.config.prelaunch_mode = false if Rails.application.config.respond_to?(:prelaunch_mode=)
    ENV.delete("INVITE_CODE")
  end

  teardown do
    # Clean up prelaunch mode after each test
    Rails.application.config.prelaunch_mode = false if Rails.application.config.respond_to?(:prelaunch_mode=)
    ENV.delete("INVITE_CODE")
  end

  # Terms and Privacy pages
  test "terms page is accessible" do
    get terms_path
    assert_response :success
    assert_select "h1", /Terms and Conditions of Use/
  end

  test "terms page contains required content" do
    get terms_path
    assert_response :success
    assert_match "501(c)(4)", response.body
    assert_match "info@garryslist.org", response.body
    assert_match "560 20th St", response.body
  end

  test "privacy page is accessible" do
    get privacy_path
    assert_response :success
    assert_select "h1", /Privacy Policy/
  end

  test "privacy page contains required content" do
    get privacy_path
    assert_response :success
    assert_match "California", response.body
    assert_match "info@garryslist.org", response.body
  end

  # Invite gate tests (when prelaunch_mode is enabled)
  test "home page shows prelaunch page when prelaunch mode enabled and not logged in" do
    with_prelaunch_mode do
      get root_path
      # Should render prelaunch template
      assert_response :success
      assert_match "under construction", response.body
    end
  end

  test "home page is accessible when user has invite cookie" do
    with_prelaunch_mode do
      cookies[:invited] = "true"
      get root_path
      assert_response :success
      # Should NOT show prelaunch page
      assert_no_match(/under construction/, response.body)
    end
  end

  test "home page is accessible when user is logged in" do
    user = users(:verified_user)
    # Sign in BEFORE enabling prelaunch mode
    sign_in_as user

    with_prelaunch_mode do
      get root_path
      assert_response :success
      # Should show feed, not prelaunch
      assert_no_match(/under construction/, response.body)
    end
  end

  test "home page is accessible without invite when prelaunch mode disabled" do
    # prelaunch_mode should already be false from setup, but be explicit
    Rails.application.config.prelaunch_mode = false

    get root_path
    assert_response :success
    assert_no_match(/under construction/, response.body)
  end

  # Footer content (test on terms page which uses main layout)
  test "footer contains 501c4 disclosure" do
    get terms_path
    assert_response :success
    assert_match "Paid for by Garry's List", response.body
    assert_match "501(c)(4)", response.body
  end

  test "footer contains terms and privacy links" do
    get terms_path
    assert_response :success
    assert_select "a[href='#{terms_path}']", text: "Terms"
    assert_select "a[href='#{privacy_path}']", text: "Privacy"
  end

  # Subscribe form on prelaunch page
  test "subscribe form works on prelaunch page" do
    with_prelaunch_mode do
      assert_difference "EmailSubscriber.count", 1 do
        post subscribe_path, params: { email: "prelaunch@example.com" }
      end

      assert_redirected_to root_path
      assert_equal "Thanks for subscribing!", flash[:notice]
    end
  end

  test "subscribe form shows error for invalid email on prelaunch page" do
    with_prelaunch_mode do
      assert_no_difference "EmailSubscriber.count" do
        post subscribe_path, params: { email: "not-valid" }
      end

      assert_redirected_to root_path
      assert_match /doesn't look like a valid email/, flash[:alert]
    end
  end

  test "prelaunch page has turbo disabled on subscribe form" do
    with_prelaunch_mode do
      get root_path
      assert_response :success
      # The form should have data-turbo="false" to prevent Turbo from handling it
      assert_select "form[action='#{subscribe_path}'][data-turbo='false']"
    end
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def with_prelaunch_mode
    # Simulate prelaunch mode by setting the config
    original_value = Rails.application.config.respond_to?(:prelaunch_mode) ? Rails.application.config.prelaunch_mode : nil

    Rails.application.config.prelaunch_mode = true
    ENV["INVITE_CODE"] = "testcode"

    yield
  ensure
    if original_value.nil?
      Rails.application.config.singleton_class.class_eval { remove_method :prelaunch_mode } rescue nil
    else
      Rails.application.config.prelaunch_mode = original_value
    end
    ENV.delete("INVITE_CODE")
  end
end
