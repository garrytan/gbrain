require "test_helper"

class Admin::DuplicatesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "index renders successfully" do
    get admin_duplicates_path
    assert_response :success
    assert_select "h1", "Duplicate Users"
  end

  test "index shows signal filter tabs" do
    get admin_duplicates_path
    assert_response :success
    assert_select "a", text: "All"
    assert_select "a", text: "Device"
    assert_select "a", text: "IP"
    assert_select "a", text: "Email"
  end

  test "index filters by signal" do
    get admin_duplicates_path(signal: :registration_ip)
    assert_response :success
  end

  test "index shows duplicate group when users share registration IP" do
    user_a = User.create!(email_address: "dup1@test.com", password: "password123", name: "Dup One", registration_ip: "9.9.9.9")
    User.create!(email_address: "dup2@test.com", password: "password123", name: "Dup Two", registration_ip: "9.9.9.9")

    get admin_duplicates_path(signal: :registration_ip)
    assert_response :success
    assert_select "a", text: "Dup One"
    assert_select "a", text: "Dup Two"
  end

  test "index shows merge link for each user in group" do
    User.create!(email_address: "dup3@test.com", password: "password123", name: "Dup Three", registration_ip: "8.8.8.8")
    User.create!(email_address: "dup4@test.com", password: "password123", name: "Dup Four", registration_ip: "8.8.8.8")

    get admin_duplicates_path(signal: :registration_ip)
    assert_response :success
    assert_select "a", text: "Merge", minimum: 2
  end

  test "index shows empty state when no duplicates" do
    # Use registration_ip with no fixture data matching
    get admin_duplicates_path(signal: :registration_ip)
    assert_response :success
    assert_select "div.card", text: /No duplicate users detected/
  end
end
