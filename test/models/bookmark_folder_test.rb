require "test_helper"

class BookmarkFolderTest < ActiveSupport::TestCase
  test "valid with name and created_by" do
    folder = BookmarkFolder.new(name: "Test Folder", created_by: users(:admin_user))
    assert folder.valid?
  end

  test "valid with notify_user" do
    folder = BookmarkFolder.new(name: "Review", notify_user: users(:garry_tan), created_by: users(:admin_user))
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

  test "notify_user is optional" do
    folder = bookmark_folders(:no_notify)
    assert_nil folder.notify_user
    assert folder.valid?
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
end
