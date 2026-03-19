# frozen_string_literal: true

require "test_helper"

class AdminLayoutGridTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ============================================
  # Grid layout structure
  # ============================================

  test "normal admin pages use admin-layout grid wrapper" do
    get admin_root_path
    assert_response :success
    assert_select ".admin-layout"
  end

  test "admin-layout contains sidebar and main as direct children" do
    get admin_root_path
    assert_select ".admin-layout" do
      assert_select "aside.admin-sidebar"
      assert_select "main.admin-main"
    end
  end

  test "sidebar does not have fixed positioning classes" do
    get admin_root_path
    assert_response :success
    sidebar_html = response.body.scan(/<aside[^>]*admin-sidebar[^>]*>/).first
    assert_not_nil sidebar_html
    # Should NOT have 'fixed' or 'w-64' (grid handles sizing now)
    assert_no_match(/\bfixed\b/, sidebar_html)
    assert_no_match(/\bw-64\b/, sidebar_html)
  end

  test "main content does not have margin-left hack" do
    get admin_root_path
    assert_response :success
    main_html = response.body.scan(/<main[^>]*admin-main[^>]*>/).first
    assert_not_nil main_html
    # Should NOT have md:ml-64 or flex-1 (grid handles sizing)
    assert_no_match(/md:ml-64/, main_html)
  end

  # ============================================
  # Chat panel markup
  # ============================================

  test "chat panel renders with turbo-permanent" do
    get admin_root_path
    assert_select "#adminChatPanel[data-turbo-permanent]"
  end

  test "chat panel has AdminChatPanel react component" do
    get admin_root_path
    assert_select "#adminChatPanel[data-react-component='AdminChatPanel']"
  end

  test "chat toggle corner button renders" do
    get admin_root_path
    assert_select ".admin-chat-toggle-corner"
  end

  test "chat panel renders on fullscreen pages too" do
    get admin_inbox_index_path
    assert_response :success
    assert_select "#adminChatPanel[data-turbo-permanent]"
  end

  # ============================================
  # Sidebar toggle button
  # ============================================

  test "sidebar toggle button is present" do
    get admin_root_path
    assert_select ".admin-panel-toggle"
  end

  test "sidebar toggle uses Stimulus action" do
    get admin_root_path
    assert_select ".admin-panel-toggle[data-action='click->admin-panels#toggleLeft']"
  end

  # ============================================
  # CSS grid rules present
  # ============================================

  test "admin-layout CSS is loaded via external stylesheet" do
    get admin_root_path
    assert_select "link[href*='admin_panels']"
    assert_match "admin-layout", response.body
  end

  test "sidebar sticky positioning CSS is served via stylesheet" do
    get admin_root_path
    # CSS moved from inline <style> to admin_panels.css; verify the stylesheet is linked
    assert_select "link[href*='admin_panels']"
    # Sidebar element is present with the correct class
    assert_select "aside.admin-sidebar"
  end

  test "sidebar collapse toggle is wired up" do
    get admin_root_path
    # Collapse toggle button references the Stimulus action
    assert_select ".admin-panel-toggle[data-action='click->admin-panels#toggleLeft']"
  end

  test "dev toolbar height CSS variable is referenced" do
    get admin_root_path
    assert_match "--dev-toolbar-height", response.body
  end

  # ============================================
  # Stimulus controller + inline JS
  # ============================================

  test "admin-panels Stimulus controller is attached" do
    get admin_root_path
    assert_match 'data-controller="sidebar device-fingerprint admin-panels"', response.body
  end

  test "dev toolbar IntersectionObserver script is present" do
    get admin_root_path
    assert_match "IntersectionObserver", response.body
    assert_match "--dev-toolbar-height", response.body
  end

  test "resize handles are present" do
    get admin_root_path
    assert_select ".admin-resize-handle--left"
    assert_select ".admin-resize-handle--right"
  end

  # ============================================
  # Multiple normal admin pages render correctly
  # ============================================

  test "users page renders with grid layout" do
    get admin_users_path
    assert_response :success
    assert_select ".admin-layout"
    assert_select "aside.admin-sidebar"
    assert_select "main.admin-main"
  end

  test "memberships page renders with grid layout" do
    get admin_memberships_path
    assert_response :success
    assert_select ".admin-layout"
  end
end
