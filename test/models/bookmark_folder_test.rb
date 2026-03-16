require "test_helper"

class BookmarkFolderTest < ActiveSupport::TestCase
  test "valid with name and created_by" do
    folder = BookmarkFolder.new(name: "Test Folder", created_by: users(:admin_user))
    assert folder.valid?
  end

  test "invalid without name" do
    folder = BookmarkFolder.new(created_by: users(:admin_user))
    assert_not folder.valid?
    assert folder.errors[:name].any?
  end

  test "invalid with duplicate name" do
    BookmarkFolder.create!(name: "Unique Name", created_by: users(:admin_user))
    folder = BookmarkFolder.new(name: "Unique Name", created_by: users(:admin_user))
    assert_not folder.valid?
    assert folder.errors[:name].any?
  end

  test "has_many notifiers through bookmark_folder_notifiers" do
    folder = bookmark_folders(:editor_review)
    assert_includes folder.notifiers, users(:garry_tan)
  end

  test "has_many post_notes" do
    folder = bookmark_folders(:editor_review)
    note = PostNote.create!(post: posts(:draft_post), author: users(:garry_tan), bookmark_folder: folder)
    assert_includes folder.post_notes, note
  end

  test "nullifies post_notes on destroy" do
    folder = bookmark_folders(:editor_review)
    note = PostNote.create!(post: posts(:draft_post), author: users(:garry_tan), bookmark_folder: folder)
    folder.destroy!
    note.reload
    assert_nil note.bookmark_folder_id
  end

  test "destroys notifiers on destroy" do
    folder = bookmark_folders(:editor_review)
    assert folder.bookmark_folder_notifiers.any?
    folder.destroy!
    assert_equal 0, BookmarkFolderNotifier.where(bookmark_folder_id: folder.id).count
  end

  test "duplicate notifier raises unique constraint error" do
    folder = bookmark_folders(:editor_review)
    user = users(:garry_tan)
    # garry_tan is already a notifier via fixture
    assert_raises(ActiveRecord::RecordNotUnique) do
      BookmarkFolderNotifier.create!(bookmark_folder: folder, user: user)
    end
  end
end
