require "test_helper"

class Admin::BookmarkFoldersControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "create returns folder json" do
    post admin_bookmark_folders_path, params: { name: "New Folder" }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "New Folder", json["name"]
    assert json["id"].present?

    folder = BookmarkFolder.find(json["id"])
    assert_equal @admin, folder.created_by
  end

  test "create with notifier_ids assigns notifiers" do
    garry = users(:garry_tan)
    post admin_bookmark_folders_path, params: { name: "With Notifiers", notifier_ids: [garry.id] }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    folder = BookmarkFolder.find(json["id"])
    assert_includes folder.notifier_ids, garry.id
  end

  test "create with duplicate name returns 422" do
    post admin_bookmark_folders_path, params: { name: "Ready for Editor Review" }, as: :json
    assert_response :unprocessable_entity

    json = JSON.parse(response.body)
    assert json["errors"].any? { |e| e.include?("Name") }
  end

  test "create without name returns 422" do
    post admin_bookmark_folders_path, params: { name: "" }, as: :json
    assert_response :unprocessable_entity
  end

  test "destroy removes folder" do
    folder = BookmarkFolder.create!(name: "Temp Folder", created_by: @admin)

    assert_difference("BookmarkFolder.count", -1) do
      delete admin_bookmark_folder_path(folder), as: :json
    end
    assert_response :success
  end

  test "destroy nullifies associated post_notes" do
    folder = BookmarkFolder.create!(name: "Temp Folder", created_by: @admin)
    note = PostNote.create!(post: posts(:draft_post), author: @admin, bookmark_folder: folder)

    delete admin_bookmark_folder_path(folder), as: :json
    assert_response :success

    note.reload
    assert_nil note.bookmark_folder_id
  end

  test "create with multiple notifier_ids assigns all notifiers" do
    garry = users(:garry_tan)
    admin = users(:admin_user)
    post admin_bookmark_folders_path, params: { name: "Multi Notify", notifier_ids: [garry.id, admin.id] }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    folder = BookmarkFolder.find(json["id"])
    assert_equal 2, folder.notifiers.count
    assert_includes folder.notifier_ids, garry.id
    assert_includes folder.notifier_ids, admin.id
  end

  test "create with invalid notifier_id silently filters them out" do
    post admin_bookmark_folders_path, params: { name: "Bad Notifier", notifier_ids: [999999] }, as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal [], json["notifier_ids"]
  end

  test "destroy non-existent folder returns 404" do
    delete admin_bookmark_folder_path(id: 999999), as: :json
    assert_response :not_found
  end

  test "requires admin authentication" do
    sign_out
    post admin_bookmark_folders_path, params: { name: "Test" }, as: :json
    assert_response :redirect
  end
end
