# frozen_string_literal: true

require "test_helper"

class NewsroomMembershipTest < ActiveSupport::TestCase
  # ── Validations ─────────────────────────────────────────

  test "valid membership" do
    m = NewsroomMembership.new(user: users(:regular_user), newsroom: newsrooms(:garrys_list), role: "editor")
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
    m = NewsroomMembership.new(user: users(:regular_user), newsroom: newsrooms(:garrys_list), role: "contributor")
    assert m.valid?
    m.save!

    m2 = NewsroomMembership.new(user: users(:regular_user), newsroom: newsrooms(:root_access), role: "author")
    assert m2.valid?
  end

  # ── Role hierarchy ──────────────────────────────────────

  test "role_at_least? — owner is at least everything" do
    m = newsroom_memberships(:admin_gl_owner)
    assert m.role_at_least?(:owner)
    assert m.role_at_least?(:editor)
    assert m.role_at_least?(:author)
    assert m.role_at_least?(:contributor)
  end

  test "role_at_least? — editor is at least editor but not owner" do
    m = NewsroomMembership.new(role: "editor")
    refute m.role_at_least?(:owner)
    assert m.role_at_least?(:editor)
    assert m.role_at_least?(:author)
    assert m.role_at_least?(:contributor)
  end

  test "role_at_least? — contributor is only contributor" do
    m = NewsroomMembership.new(role: "contributor")
    refute m.role_at_least?(:owner)
    refute m.role_at_least?(:editor)
    refute m.role_at_least?(:author)
    assert m.role_at_least?(:contributor)
  end

  test "role_at_least? — guards against corrupt DB value" do
    m = NewsroomMembership.new
    # Simulate corrupt/legacy DB value by writing directly to the attribute store
    m.instance_variable_set(:@attributes, m.instance_variable_get(:@attributes).tap { |a|
      a.write_from_database("role", "bogus")
    })
    refute m.role_at_least?(:editor)
  end

  test "role_at_least? — invalid minimum role returns false" do
    m = NewsroomMembership.new(role: "editor")
    refute m.role_at_least?(:bogus)
  end

  # ── Last owner protection ───────────────────────────────

  test "cannot destroy the last owner" do
    gl = newsrooms(:garrys_list)
    owners = gl.newsroom_memberships.owner

    # Destroy all but one owner
    owners.offset(1).each(&:destroy!)

    last_owner = owners.reload.first
    refute last_owner.destroy, "Should not destroy the last owner"
    assert_includes last_owner.errors[:base], "Newsroom must have at least one owner"
  end

  test "can destroy an owner if another owner exists" do
    gl = newsrooms(:garrys_list)
    owners = gl.newsroom_memberships.owner
    assert owners.count >= 2, "Fixture should have at least 2 GL owners"

    assert owners.first.destroy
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
