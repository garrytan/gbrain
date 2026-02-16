require "test_helper"

class UserBlockTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @admin = users(:admin_user)
    @blocked = users(:blocked_user)
  end

  test "blocked? returns true for blocked user" do
    assert @blocked.blocked?
  end

  test "blocked? returns false for normal user" do
    assert_not @user.blocked?
  end

  test "block! sets blocked_at and blocked_by" do
    @user.block!(by: @admin)
    @user.reload

    assert @user.blocked?
    assert_equal @admin, @user.blocked_by
    assert_in_delta Time.current, @user.blocked_at, 5.seconds
  end

  test "block! destroys all sessions" do
    @user.sessions.create!
    @user.sessions.create!
    assert_equal 2, @user.sessions.count

    @user.block!(by: @admin)
    assert_equal 0, @user.sessions.count
  end

  test "unblock! clears blocked_at and blocked_by" do
    @blocked.unblock!
    @blocked.reload

    assert_not @blocked.blocked?
    assert_nil @blocked.blocked_at
    assert_nil @blocked.blocked_by
  end

  test "blocked scope returns only blocked users" do
    blocked_users = User.blocked
    assert_includes blocked_users, @blocked
    assert_not_includes blocked_users, @user
  end

  test "not_blocked scope excludes blocked users" do
    not_blocked = User.not_blocked
    assert_includes not_blocked, @user
    assert_not_includes not_blocked, @blocked
  end

  test "blocked_by association returns the admin who blocked" do
    assert_equal @admin, @blocked.blocked_by
  end
end
