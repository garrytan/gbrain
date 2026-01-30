require "test_helper"

class WaitlistEntriesControllerTest < ActionDispatch::IntegrationTest
  test "creates waitlist entry with valid email" do
    assert_difference "WaitlistEntry.count", 1 do
      post waitlist_path, params: { email: "newuser@example.com" }
    end

    assert_redirected_to root_path
    assert_equal "You're on the list! We'll notify you when we launch.", flash[:notice]
  end

  test "rejects invalid email" do
    assert_no_difference "WaitlistEntry.count" do
      post waitlist_path, params: { email: "not-valid" }
    end

    assert_redirected_to root_path
    assert_match /doesn't look like a valid email/, flash[:alert]
  end

  test "rejects duplicate email" do
    WaitlistEntry.create!(email: "existing@example.com")

    assert_no_difference "WaitlistEntry.count" do
      post waitlist_path, params: { email: "existing@example.com" }
    end

    assert_redirected_to root_path
    assert_match /already on the waitlist/, flash[:alert]
  end

  test "handles blank email" do
    assert_no_difference "WaitlistEntry.count" do
      post waitlist_path, params: { email: "" }
    end

    assert_redirected_to root_path
  end
end
