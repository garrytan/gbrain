# frozen_string_literal: true

require "test_helper"

class Admin::Odo::VoicesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @garry = users(:garry_tan)
    @voice = writing_voices(:garry_voice)
    sign_in_as(@admin)
  end

  test "index shows voices for user" do
    get admin_odo_user_voices_path(@garry)
    assert_response :success
  end

  test "show displays voice detail" do
    get admin_odo_user_voice_path(@garry, @voice)
    assert_response :success
    assert_match "Core Energy", response.body
  end

  test "new renders form" do
    get new_admin_odo_user_voice_path(@garry)
    assert_response :success
  end

  test "create saves new voice" do
    assert_difference "WritingVoice.count", 1 do
      post admin_odo_user_voices_path(@garry), params: {
        writing_voice: { name: "Test Voice", status: "draft" }
      }
    end
    assert_redirected_to admin_odo_user_voice_path(@garry, WritingVoice.last)
  end

  test "edit renders form" do
    get edit_admin_odo_user_voice_path(@garry, @voice)
    assert_response :success
  end

  test "update saves changes" do
    patch admin_odo_user_voice_path(@garry, @voice), params: {
      writing_voice: { name: "Updated Name" }
    }
    assert_redirected_to admin_odo_user_voice_path(@garry, @voice)
    assert_equal "Updated Name", @voice.reload.name
  end

  test "activate sets voice active" do
    draft = writing_voices(:draft_voice)
    draft.update_columns(
      voice_dna: { "core_energy" => "X", "tonal_signature" => "Y", "rhythm" => "Z" },
      user_id: @garry.id
    )
    post activate_admin_odo_user_voice_path(@garry, draft)
    assert_equal "active", draft.reload.status
  end

  test "archive archives voice" do
    post archive_admin_odo_user_voice_path(@garry, @voice)
    assert_equal "archived", @voice.reload.status
  end

  test "destroy deletes voice" do
    voice = WritingVoice.create!(user: @garry, name: "Deletable", status: "draft")
    assert_difference "WritingVoice.count", -1 do
      delete admin_odo_user_voice_path(@garry, voice)
    end
    assert_redirected_to admin_odo_user_voices_path(@garry)
  end
end
