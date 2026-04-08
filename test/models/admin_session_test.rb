# frozen_string_literal: true

require "test_helper"

class AdminSessionTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    # verified_user is used because they have no newsroom memberships in fixtures;
    # regular_user already has an editor membership to garrys_list.
    @regular = users(:verified_user)
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)
  end

  # --- #access? ---

  test "system admin has access" do
    session = AdminSession.new(user: @admin, session: {})
    assert session.access?
  end

  test "non-admin with newsroom membership has access" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: :editor)
    session = AdminSession.new(user: @regular, session: {})
    assert session.access?
  end

  test "non-admin without membership has no access" do
    session = AdminSession.new(user: @regular, session: {})
    assert_not session.access?
  end

  test "nil user has no access" do
    session = AdminSession.new(user: nil, session: {})
    assert_not session.access?
  end

  # --- #system_admin? ---

  test "admin user is system admin" do
    session = AdminSession.new(user: @admin, session: {})
    assert session.system_admin?
  end

  test "non-admin user is not system admin" do
    session = AdminSession.new(user: @regular, session: {})
    assert_not session.system_admin?
  end

  # --- #newsroom ---

  test "no session state returns first available newsroom" do
    session = AdminSession.new(user: @admin, session: {})
    assert_equal Newsroom.order(:name).first, session.newsroom
  end

  test "valid session newsroom_id returns that newsroom" do
    hash = { admin_newsroom_id: @ra.id }
    session = AdminSession.new(user: @admin, session: hash)
    assert_equal @ra, session.newsroom
  end

  test "stale session newsroom_id clears session and falls back" do
    hash = { admin_newsroom_id: @ra.id }
    # Regular user with only GL membership — can't access RA
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: :editor)
    session = AdminSession.new(user: @regular, session: hash)
    assert_equal @gl, session.newsroom
    assert_nil hash[:admin_newsroom_id]
  end

  test "nonexistent newsroom_id clears session and falls back" do
    hash = { admin_newsroom_id: -999 }
    session = AdminSession.new(user: @admin, session: hash)
    assert_equal Newsroom.order(:name).first, session.newsroom
    assert_nil hash[:admin_newsroom_id]
  end

  # --- #newsrooms ---

  test "system admin sees all newsrooms" do
    session = AdminSession.new(user: @admin, session: {})
    assert_equal Newsroom.order(:name).to_a, session.newsrooms.to_a
  end

  test "non-admin sees only newsrooms with membership" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: :editor)
    session = AdminSession.new(user: @regular, session: {})
    assert_equal [@gl], session.newsrooms.to_a
  end

  # --- #switch_newsroom ---

  test "switch to valid newsroom persists to session and returns true" do
    hash = {}
    session = AdminSession.new(user: @admin, session: hash)
    assert session.switch_newsroom(@ra)
    assert_equal @ra.id, hash[:admin_newsroom_id]
    assert_equal @ra, session.newsroom
  end

  test "switch to inaccessible newsroom returns false and leaves session unchanged" do
    hash = {}
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: :editor)
    session = AdminSession.new(user: @regular, session: hash)
    assert_not session.switch_newsroom(@ra)
    assert_nil hash[:admin_newsroom_id]
  end

  test "switch to nil newsroom returns false" do
    hash = {}
    session = AdminSession.new(user: @admin, session: hash)
    assert_not session.switch_newsroom(nil)
    assert_nil hash[:admin_newsroom_id]
  end
end
