# frozen_string_literal: true

require "test_helper"

class Newsrooms::SourcesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    sign_in_as @admin
  end

  test "show redirects to X tab" do
    get newsrooms_sources_path(@newsroom)
    assert_redirected_to newsrooms_sources_x_index_path(@newsroom)
  end

  test "unauthenticated redirected" do
    sign_out
    get newsrooms_sources_path(@newsroom)
    assert_response :redirect
  end

  test "non-admin denied" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author
    get newsrooms_sources_path(@newsroom)
    assert_response :redirect
  end
end
