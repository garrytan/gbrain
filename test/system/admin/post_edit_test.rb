require "application_system_test_case"

class Admin::PostEditTest < ApplicationSystemTestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
  end

  # Helper to visit edit page using numeric ID
  def visit_post_edit
    visit "/admin/posts/#{@post.id}/edit"
  end

  test "default tab is Post Content" do
    sign_in(@admin)
    visit_post_edit

    assert_selector ".tab--active", text: "Post Content"
    assert_selector ".tab-pane.active"
  end

  test "clicking AI Logs tab switches tab" do
    sign_in(@admin)
    visit_post_edit

    click_link "AI Logs"

    assert_selector ".tab--active", text: "AI Logs"
    assert_current_path %r{/admin/posts/\d+/edit\?tab=ai-logs}
  end

  test "clicking Content Debug tab switches tab" do
    sign_in(@admin)
    visit_post_edit

    click_link "Content Debug"

    assert_selector ".tab--active", text: "Content Debug"
    assert_current_path %r{/admin/posts/\d+/edit\?tab=debug}
  end

  test "tab persists on page reload" do
    sign_in(@admin)
    url_with_tab = "/admin/posts/#{@post.id}/edit?tab=debug"
    visit url_with_tab

    assert_selector ".tab--active", text: "Content Debug"

    # Reload by visiting the same URL again
    visit url_with_tab

    assert_selector ".tab--active", text: "Content Debug"
  end

  test "form submission works from Post Content tab" do
    sign_in(@admin)
    visit_post_edit

    new_title = "Updated Title #{Time.current.to_i}"
    fill_in "Title", with: new_title

    # Save button is in the editor toolbar (AJAX save, not traditional form submit)
    find("button[data-action='click->editor-toolbar#save']").click

    # Wait for AJAX save confirmation toast
    assert_selector ".editor-toast", text: "Saved", wait: 5

    # Reload to verify the title persisted
    visit_post_edit
    assert_field "Title", with: new_title
  end

  test "tabs are displayed in correct order" do
    sign_in(@admin)
    visit_post_edit

    tabs = all(".tab").map(&:text)
    assert_equal ["Post Content", "Research", "AI Logs", "Content Debug"], tabs
  end

  test "only one tab is active at a time" do
    sign_in(@admin)
    visit_post_edit

    # Check default state
    assert_equal 1, all(".tab--active").count

    # Click another tab
    click_link "AI Logs"

    # Still only one active tab
    assert_equal 1, all(".tab--active").count
    assert_selector ".tab--active", text: "AI Logs"
  end

  test "editor buttons are accessible at mobile viewport" do
    sign_in(@admin)
    page.driver.browser.manage.window.resize_to(375, 812)
    visit_post_edit

    # Topbar buttons should be visible
    assert_selector ".editor-topbar .topbar-btn", minimum: 2

    # Save button should be visible and clickable
    save_btn = find("button[data-action='click->editor-toolbar#save']")
    assert save_btn.visible?
  end
end
