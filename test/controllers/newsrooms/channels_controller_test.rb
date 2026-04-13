# frozen_string_literal: true

require "test_helper"

class Newsrooms::ChannelsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    @channel = channels(:housing)
    sign_in_as @admin
  end

  # -- Auth tests --

  test "unauthenticated user is redirected" do
    sign_out
    get newsrooms_channels_path(@newsroom)
    assert_response :redirect
  end

  test "non-admin role is denied" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author

    get newsrooms_channels_path(@newsroom)
    assert_response :redirect
  end

  # -- Index --

  test "index lists channels" do
    get newsrooms_channels_path(@newsroom)
    assert_response :success
    assert_select "table"
    assert_select "a", text: @channel.display_name
  end

  test "index excludes system channels" do
    get newsrooms_channels_path(@newsroom)
    assert_response :success
    assert_select "a", text: channels(:ignored).display_name, count: 0
  end

  test "cannot show a system channel directly" do
    get newsrooms_channel_path(@newsroom, channels(:ignored))
    assert_response :not_found
  end

  test "cannot edit a system channel directly" do
    get edit_newsrooms_channel_path(@newsroom, channels(:ignored))
    assert_response :not_found
  end

  # -- Show --

  test "show displays channel with posts" do
    get newsrooms_channel_path(@newsroom, @channel)
    assert_response :success
    assert_select "h1", @channel.display_name
  end

  # -- New / Create --

  test "new renders form" do
    get new_newsrooms_channel_path(@newsroom)
    assert_response :success
    assert_select "form"
  end

  test "create saves channel" do
    assert_difference -> { @newsroom.channels.count }, 1 do
      post newsrooms_channels_path(@newsroom), params: {
        channel: { display_name: "Transit", name: "transit", channel_type: "issue" }
      }
    end
    assert_redirected_to newsrooms_channel_path(@newsroom, Channel.last)
  end

  test "create with invalid data re-renders form" do
    assert_no_difference -> { Channel.count } do
      post newsrooms_channels_path(@newsroom), params: {
        channel: { display_name: "", name: "", channel_type: "" }
      }
    end
    assert_response :unprocessable_entity
  end

  # -- Edit / Update --

  test "edit renders form" do
    get edit_newsrooms_channel_path(@newsroom, @channel)
    assert_response :success
    assert_select "form"
  end

  test "update saves changes" do
    patch newsrooms_channel_path(@newsroom, @channel), params: {
      channel: { display_name: "Housing & Zoning" }
    }
    assert_redirected_to newsrooms_channel_path(@newsroom, @channel)
    assert_equal "Housing & Zoning", @channel.reload.display_name
  end

  # -- Destroy --

  test "destroy deletes channel" do
    assert_difference -> { @newsroom.channels.count }, -1 do
      delete newsrooms_channel_path(@newsroom, @channel)
    end
    assert_redirected_to newsrooms_channels_path(@newsroom)
  end

  # -- Cross-newsroom isolation --

  test "cannot access channel from another newsroom" do
    other_newsroom = newsrooms(:root_access)
    other_channel = Channel.create!(name: "ra_test", display_name: "RA Test", channel_type: "issue", newsroom: other_newsroom)

    get newsrooms_channel_path(@newsroom, other_channel)
    assert_response :not_found
  end

  # -- Theme --

  test "renders theme CSS" do
    get newsrooms_channels_path(@newsroom)
    assert_response :success
    assert_select "style", /--admin-sidebar-bg/
  end
end
