# frozen_string_literal: true

require "test_helper"

class Newsrooms::MembershipsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    @membership = newsroom_memberships(:garry_gl_owner)
    sign_in_as @admin
  end

  test "index lists team members" do
    get newsrooms_memberships_path(@newsroom)
    assert_response :success
    assert_select "table"
  end

  test "edit renders the role form" do
    get edit_newsrooms_membership_path(@newsroom, @membership)
    assert_response :success
    assert_select "form"
  end

  test "update changes the role" do
    other_membership = newsroom_memberships(:editor_gl)
    patch newsrooms_membership_path(@newsroom, other_membership), params: {
      newsroom_membership: { role: "author" }
    }
    assert_redirected_to newsrooms_memberships_path(@newsroom)
    other_membership.reload
    assert_equal "author", other_membership.role
  end

  test "destroy removes member from newsroom" do
    other_membership = newsroom_memberships(:editor_gl)
    assert_difference -> { @newsroom.newsroom_memberships.count }, -1 do
      delete newsrooms_membership_path(@newsroom, other_membership)
    end
    assert_redirected_to newsrooms_memberships_path(@newsroom)
  end

  test "cannot remove last admin" do
    # Ensure only one admin exists
    @newsroom.newsroom_memberships.where.not(id: @membership.id).admin.destroy_all

    delete newsrooms_membership_path(@newsroom, @membership)
    assert_redirected_to newsrooms_memberships_path(@newsroom)
    assert @membership.reload.persisted?
  end

  test "requires admin role" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author

    get newsrooms_memberships_path(@newsroom)
    assert_response :redirect
  end
end
