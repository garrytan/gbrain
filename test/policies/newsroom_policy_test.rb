# frozen_string_literal: true

require "test_helper"

class NewsroomPolicyTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @admin_user = users(:admin_user) # system admin + newsroom admin
    @regular = users(:regular_user)  # no memberships by default
  end

  # ── role ─────────────────────────────────────────────────

  test "returns role for a member" do
    assert_equal :admin, policy_for(@admin_user).role
  end

  test "returns nil for a non-member" do
    assert_nil policy_for(@regular).role
  end

  test "returns nil for nil user" do
    assert_nil policy_for(nil).role
  end

  # ── cascading authorization ─────────────────────────────

  test "admin role cascades to editor and author" do
    user = create_member(@gl, role: :admin)
    p = policy_for(user)

    assert p.admin.authorized?
    assert p.editor.authorized?
    assert p.author.authorized?
  end

  test "editor cascades to author but not admin" do
    user = create_member(@gl, role: :editor)
    p = policy_for(user)

    refute p.admin.authorized?
    assert p.editor.authorized?
    assert p.author.authorized?
  end

  test "author does not cascade up" do
    user = create_member(@gl, role: :author)
    p = policy_for(user)

    refute p.admin.authorized?
    refute p.editor.authorized?
    assert p.author.authorized?
  end

  test "non-member is not authorized for any role" do
    p = policy_for(@regular)

    refute p.admin.authorized?
    refute p.editor.authorized?
    refute p.author.authorized?
  end

  test "super admin cascades to everything" do
    p = policy_for(@admin_user)

    assert p.super_admin.authorized?
    assert p.admin.authorized?
    assert p.editor.authorized?
    assert p.author.authorized?
  end

  test "nil user is not authorized" do
    p = policy_for(nil)

    refute p.author.authorized?
    refute p.super_admin.authorized?
  end

  # ── authorize! ──────────────────────────────────────────

  test "authorize! returns self when authorized" do
    user = create_member(@gl, role: :editor)
    role = policy_for(user).editor
    assert_equal role, role.authorize!
  end

  test "authorize! raises when not authorized" do
    role = policy_for(@regular).editor
    assert_raises(Gatekeeper::NotAuthorizedError) { role.authorize! }
  end

  # ── policy scope (newsroom boundary) ────────────────────

  test "scope filters by newsroom" do
    p = policy_for(@admin_user)
    assert_equal Post.where(newsroom: @gl).to_sql, p.scope(Post).to_sql
  end

  test "scope works on existing relations" do
    p = policy_for(@admin_user)
    expected = Post.published.where(newsroom: @gl).to_sql
    assert_equal expected, p.scope(Post.published).to_sql
  end

  # ── role scope ──────────────────────────────────────────

  test "editor role scope returns all newsroom posts" do
    user = create_member(@gl, role: :editor)
    scope = policy_for(user).editor.scope(Post, owned_by: :author)
    assert_equal Post.where(newsroom: @gl).to_sql, scope.to_sql
  end

  test "author role scope filters by ownership" do
    user = create_member(@gl, role: :author)
    scope = policy_for(user).editor.scope(Post, owned_by: :author)
    assert_equal Post.where(newsroom: @gl, author: user).to_sql, scope.to_sql
  end

  test "admin role scope returns all newsroom posts" do
    user = create_member(@gl, role: :admin)
    scope = policy_for(user).editor.scope(Post, owned_by: :author)
    assert_equal Post.where(newsroom: @gl).to_sql, scope.to_sql
  end

  test "role scope without owned_by returns full newsroom scope" do
    user = create_member(@gl, role: :author)
    scope = policy_for(user).author.scope(Post)
    assert_equal Post.where(newsroom: @gl).to_sql, scope.to_sql
  end

  test "super admin gets full newsroom scope" do
    scope = policy_for(@admin_user).editor.scope(Post, owned_by: :author)
    assert_equal Post.where(newsroom: @gl).to_sql, scope.to_sql
  end

  private

  def policy_for(user)
    NewsroomPolicy.new(user: user, newsroom: @gl)
  end

  def create_member(newsroom, role:)
    user = User.create!(
      email_address: "#{role}-#{SecureRandom.hex(4)}@example.com",
      password: "password", password_confirmation: "password",
      name: "Test #{role.to_s.capitalize}", admin: false,
      accepted_tos_at: Time.current
    )
    NewsroomMembership.create!(user: user, newsroom: newsroom, role: role)
    user
  end
end
