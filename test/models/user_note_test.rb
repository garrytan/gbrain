require "test_helper"

class UserNoteTest < ActiveSupport::TestCase
  test "valid with user, author, and body" do
    note = UserNote.new(
      user: users(:regular_user),
      author: users(:admin_user),
      body: "A test note"
    )
    assert note.valid?
  end

  test "invalid without body" do
    note = UserNote.new(
      user: users(:regular_user),
      author: users(:admin_user),
      body: ""
    )
    assert_not note.valid?
    assert_includes note.errors[:body], "can't be blank"
  end

  test "invalid without user" do
    note = UserNote.new(
      author: users(:admin_user),
      body: "A note"
    )
    assert_not note.valid?
  end

  test "invalid without author" do
    note = UserNote.new(
      user: users(:regular_user),
      body: "A note"
    )
    assert_not note.valid?
  end

  test "newest_first scope orders by created_at desc" do
    user = users(:regular_user)
    notes = user.user_notes.newest_first
    assert_equal user_notes(:garry_note_on_regular), notes.first
    assert_equal user_notes(:admin_note_on_regular), notes.last
  end

  test "user.user_notes returns notes on that user" do
    user = users(:regular_user)
    assert_includes user.user_notes, user_notes(:admin_note_on_regular)
    assert_includes user.user_notes, user_notes(:garry_note_on_regular)
  end

  test "user.authored_notes returns notes written by that user" do
    admin = users(:admin_user)
    assert_includes admin.authored_notes, user_notes(:admin_note_on_regular)
    assert_not_includes admin.authored_notes, user_notes(:garry_note_on_regular)
  end

  test "invalid when body exceeds 5000 characters" do
    note = UserNote.new(user: users(:regular_user), author: users(:admin_user), body: "x" * 5001)
    assert_not note.valid?
    assert_includes note.errors[:body], "is too long (maximum is 5000 characters)"
  end

  test "dependent destroy removes notes when user is deleted" do
    user = User.create!(email_address: "temp-note-target@example.com", password: "password12345", name: "Temp User")
    note = UserNote.create!(user: user, author: users(:admin_user), body: "Will be deleted")

    user.destroy!
    assert_not UserNote.exists?(note.id)
  end

  test "dependent nullify clears author_id when author is deleted" do
    author = User.create!(email_address: "temp-note-author@example.com", password: "password12345", name: "Temp Author", admin: true)
    note = UserNote.create!(user: users(:regular_user), author: author, body: "Author will be deleted")

    author.destroy!
    note.reload
    assert_nil note.author_id
  end

  # ─── rating validation ────────────────────────────────────

  test "valid with rating 1 through 5" do
    (1..5).each do |r|
      note = UserNote.new(user: users(:regular_user), author: users(:admin_user), body: "Note", rating: r)
      assert note.valid?, "Expected rating #{r} to be valid"
    end
  end

  test "valid with nil rating" do
    note = UserNote.new(user: users(:regular_user), author: users(:admin_user), body: "Note", rating: nil)
    assert note.valid?
  end

  test "invalid with rating 0" do
    note = UserNote.new(user: users(:regular_user), author: users(:admin_user), body: "Note", rating: 0)
    assert_not note.valid?
    assert note.errors[:rating].any?
  end

  test "invalid with rating 6" do
    note = UserNote.new(user: users(:regular_user), author: users(:admin_user), body: "Note", rating: 6)
    assert_not note.valid?
    assert note.errors[:rating].any?
  end

  test "invalid with negative rating" do
    note = UserNote.new(user: users(:regular_user), author: users(:admin_user), body: "Note", rating: -1)
    assert_not note.valid?
  end

  test "rated scope returns only notes with ratings" do
    # blocked_user and verified_user have rated notes from fixtures
    all_rated = UserNote.rated
    assert all_rated.any?, "Expected at least one rated note in fixtures"
    all_rated.each do |note|
      assert_not_nil note.rating
    end
    # Unrated notes should not appear
    unrated_ids = UserNote.where(rating: nil).pluck(:id)
    rated_ids = all_rated.pluck(:id)
    assert_empty unrated_ids & rated_ids
  end
end
