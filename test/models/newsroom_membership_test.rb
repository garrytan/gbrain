# frozen_string_literal: true

require "test_helper"

class NewsroomMembershipTest < ActiveSupport::TestCase
  # ── Validations ─────────────────────────────────────────

  test "valid membership" do
    # verified_user has no fixture memberships; regular_user is already an
    # editor on garrys_list (fixture editor_gl) so reusing it would trip
    # the uniqueness validation.
    m = NewsroomMembership.new(user: users(:verified_user), newsroom: newsrooms(:garrys_list), role: "editor")
    assert m.valid?
  end

  test "requires role" do
    m = NewsroomMembership.new(user: users(:regular_user), newsroom: newsrooms(:garrys_list))
    refute m.valid?
    assert_includes m.errors[:role], "can't be blank"
  end

  test "rejects invalid role" do
    assert_raises(ArgumentError) do
      NewsroomMembership.new(user: users(:regular_user), newsroom: newsrooms(:garrys_list), role: "superadmin")
    end
  end

  test "enforces uniqueness of user per newsroom" do
    m = NewsroomMembership.new(user: users(:admin_user), newsroom: newsrooms(:garrys_list), role: "editor")
    refute m.valid?
    assert_includes m.errors[:user_id], "has already been taken"
  end

  test "same user can have memberships in different newsrooms" do
    # verified_user has no fixture memberships; regular_user already has an
    # editor membership to garrys_list (fixture editor_gl).
    m = NewsroomMembership.new(user: users(:verified_user), newsroom: newsrooms(:garrys_list), role: "author")
    assert m.valid?
    m.save!

    m2 = NewsroomMembership.new(user: users(:verified_user), newsroom: newsrooms(:root_access), role: "author")
    assert m2.valid?
  end

  # ── Roles ─────────────────────────────────────────────────

  test "ROLES contains admin, editor, author" do
    assert_equal %w[admin editor author], NewsroomMembership::ROLES
  end

  test "enum defines admin?, editor?, author?" do
    m = NewsroomMembership.new(role: "admin")
    assert m.admin?
    refute m.editor?

    m = NewsroomMembership.new(role: "editor")
    assert m.editor?
    refute m.admin?

    m = NewsroomMembership.new(role: "author")
    assert m.author?
    refute m.editor?
  end

  test "rejects old role names" do
    assert_raises(ArgumentError) { NewsroomMembership.new(role: "owner") }
    assert_raises(ArgumentError) { NewsroomMembership.new(role: "contributor") }
  end

  # ── Last admin protection ───────────────────────────────

  test "cannot destroy the last admin" do
    gl = newsrooms(:garrys_list)
    admins = gl.newsroom_memberships.admin

    # Destroy all but one admin
    admins.offset(1).each(&:destroy!)

    last_admin = admins.reload.first
    refute last_admin.destroy, "Should not destroy the last admin"
    assert_includes last_admin.errors[:base], "Newsroom must have at least one admin"
  end

  test "can destroy an admin if another admin exists" do
    gl = newsrooms(:garrys_list)
    admins = gl.newsroom_memberships.admin
    assert admins.count >= 2, "Fixture should have at least 2 GL admins"

    assert admins.first.destroy
  end

  # ── Associations ────────────────────────────────────────

  test "user has newsroom_memberships" do
    admin = users(:admin_user)
    assert admin.newsroom_memberships.any?
  end

  test "user has newsrooms through memberships" do
    admin = users(:admin_user)
    assert_includes admin.newsrooms, newsrooms(:garrys_list)
    assert_includes admin.newsrooms, newsrooms(:root_access)
  end

  test "newsroom has members through memberships" do
    gl = newsrooms(:garrys_list)
    assert_includes gl.members, users(:admin_user)
  end
end
