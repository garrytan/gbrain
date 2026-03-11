require "test_helper"

class Admin::UserNotesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @garry = users(:garry_tan)
    @target_user = users(:regular_user)
    sign_in_as(@admin)
  end

  # ─────────────────────────────────────────────────
  # Index
  # ─────────────────────────────────────────────────

  test "index returns JSON array of notes for user" do
    get admin_user_user_notes_path(@target_user, format: :json)
    assert_response :success

    notes = JSON.parse(response.body)
    assert_kind_of Array, notes
    assert_equal 2, notes.size
    assert_equal %w[id body rating author_name author_id created_at can_delete].sort, notes.first.keys.sort
  end

  test "index returns notes newest first" do
    get admin_user_user_notes_path(@target_user, format: :json)
    notes = JSON.parse(response.body)

    timestamps = notes.map { |n| n["created_at"] }
    assert_equal timestamps, timestamps.sort.reverse
  end

  test "index includes can_delete true for own notes" do
    get admin_user_user_notes_path(@target_user, format: :json)
    notes = JSON.parse(response.body)

    own_note = notes.find { |n| n["author_id"] == @admin.id }
    other_note = notes.find { |n| n["author_id"] == @garry.id }

    assert own_note["can_delete"]
    assert_not other_note["can_delete"]
  end

  test "index returns empty array for user with no notes" do
    user_without_notes = users(:passwordless_user)
    get admin_user_user_notes_path(user_without_notes, format: :json)
    assert_response :success

    notes = JSON.parse(response.body)
    assert_equal [], notes
  end

  # ─────────────────────────────────────────────────
  # Create
  # ─────────────────────────────────────────────────

  test "create with valid body returns 201" do
    assert_difference("UserNote.count", 1) do
      post admin_user_user_notes_path(@target_user, format: :json), params: { body: "New note" }
    end

    assert_response :created
    note = JSON.parse(response.body)
    assert_equal "New note", note["body"]
    assert_equal @admin.display_name, note["author_name"]
    assert_equal @admin.id, note["author_id"]
    assert note["can_delete"]
  end

  test "create sets current admin as author" do
    post admin_user_user_notes_path(@target_user, format: :json), params: { body: "Test" }

    created_note = UserNote.last
    assert_equal @admin.id, created_note.author_id
    assert_equal @target_user.id, created_note.user_id
  end

  test "create with valid rating saves the rating" do
    post admin_user_user_notes_path(@target_user, format: :json), params: { body: "Rated note", rating: 4 }

    assert_response :created
    note = JSON.parse(response.body)
    assert_equal 4, note["rating"]
    assert_equal 4, UserNote.last.rating
  end

  test "create without rating saves nil rating" do
    post admin_user_user_notes_path(@target_user, format: :json), params: { body: "Unrated note" }

    assert_response :created
    note = JSON.parse(response.body)
    assert_nil note["rating"]
    assert_nil UserNote.last.rating
  end

  test "create with invalid rating returns 422" do
    assert_no_difference("UserNote.count") do
      post admin_user_user_notes_path(@target_user, format: :json), params: { body: "Bad rating", rating: 7 }
    end

    assert_response :unprocessable_entity
  end

  test "create with blank body returns 422" do
    assert_no_difference("UserNote.count") do
      post admin_user_user_notes_path(@target_user, format: :json), params: { body: "" }
    end

    assert_response :unprocessable_entity
    errors = JSON.parse(response.body)
    assert_includes errors["errors"], "Body can't be blank"
  end

  # ─────────────────────────────────────────────────
  # Destroy
  # ─────────────────────────────────────────────────

  test "destroy own note succeeds" do
    note = user_notes(:admin_note_on_regular)
    assert_difference("UserNote.count", -1) do
      delete admin_user_user_note_path(@target_user, note, format: :json)
    end

    assert_response :success
  end

  test "destroy another admin's note returns 403" do
    note = user_notes(:garry_note_on_regular)
    assert_no_difference("UserNote.count") do
      delete admin_user_user_note_path(@target_user, note, format: :json)
    end

    assert_response :forbidden
  end

  # ─────────────────────────────────────────────────
  # Auth
  # ─────────────────────────────────────────────────

  test "non-admin gets redirected" do
    sign_in_as(users(:regular_user))
    get admin_user_user_notes_path(@target_user, format: :json)
    assert_response :not_found
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.session] = Current.session.id
      cookies[CookieNames.session.to_s] = cookie_jar[CookieNames.session]

      if user.admin?
        cookie_jar.signed[CookieNames.admin] = user.id
        cookies[CookieNames.admin.to_s] = cookie_jar[CookieNames.admin]
      else
        cookies.delete(CookieNames.admin.to_s)
      end
    end
  end
end
