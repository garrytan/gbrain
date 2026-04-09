require "test_helper"

class Admin::DocsControllerTest < ActionDispatch::IntegrationTest
  setup do
    sign_in_as(users(:admin_user))
  end

  test "index page renders" do
    get admin_docs_root_path
    assert_response :success
  end

  test "non-admin is denied access" do
    sign_in_as(users(:regular_user))
    get admin_docs_root_path
    assert_response :redirect
  end

  # Loop through every content page and verify it renders without error.
  Dir[Rails.root.join("app/content/admin/pages/**/*.html*")].each do |path|
    # Turn "app/content/admin/pages/posts/editing.html.md" into "posts/editing"
    relative = path.delete_prefix(Rails.root.join("app/content/admin/pages/").to_s)
                    .sub(/\.html\.\w+$/, "")

    next if relative == "index" # covered by the index test above

    test "renders /admin/docs/#{relative}" do
      get "/admin/docs/#{relative}"
      assert_response :success
    end
  end
end
