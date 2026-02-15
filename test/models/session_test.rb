require "test_helper"

class SessionTest < ActiveSupport::TestCase
  test "clear_after_restore! deletes all sessions and returns count" do
    user = users(:regular_user)
    user.sessions.create!
    user.sessions.create!
    user.sessions.create!
    initial_count = Session.count
    assert initial_count >= 3

    cleared = Session.clear_after_restore!
    assert_equal initial_count, cleared
    assert_equal 0, Session.count
  end

  test "clear_after_restore! returns 0 when no sessions exist" do
    Session.delete_all
    assert_equal 0, Session.clear_after_restore!
  end

  test "impersonating_user association" do
    admin = users(:admin_user)
    target = users(:regular_user)
    session = admin.sessions.create!(impersonating_user: target)

    assert_equal target, session.reload.impersonating_user
    assert_equal admin, session.user
  end

  test "impersonating_user is optional" do
    session = users(:admin_user).sessions.create!
    assert_nil session.impersonating_user_id
    assert_nil session.impersonating_user
  end
end
