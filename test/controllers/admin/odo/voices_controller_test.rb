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

  # --- Extraction wizard controller tests ---

  test "add_sources creates ContentSource records and enqueues jobs" do
    voice = WritingVoice.create!(user: @garry, name: "Extract Test", status: "draft")
    text = "Here is my writing sample. I write like this."

    assert_difference "ContentSource.count", 1 do
      post add_sources_admin_odo_user_voice_path(@garry, voice), params: { samples_text: text }
    end
    assert_redirected_to admin_odo_user_voice_path(@garry, voice)
    assert_match "1 source(s) added", flash[:notice]
  end

  test "add_sources rejects empty text" do
    voice = WritingVoice.create!(user: @garry, name: "Extract Test", status: "draft")
    post add_sources_admin_odo_user_voice_path(@garry, voice), params: { samples_text: "" }
    assert_redirected_to admin_odo_user_voice_path(@garry, voice)
    assert_match "No samples", flash[:alert]
  end

  test "extraction_status returns JSON with source progress" do
    voice = writing_voices(:extracting_voice)
    # extracting_voice belongs to admin_user, so set it to garry for route
    voice.update_column(:user_id, @garry.id)

    get extraction_status_admin_odo_user_voice_path(@garry, voice), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "extracting", data["voice_status"]
    assert_kind_of Array, data["sources"]
    assert data["sources"].length >= 2 # text + url samples from fixture
  end

  test "extraction_status returns empty when no bundle" do
    voice = WritingVoice.create!(user: @garry, name: "No Bundle", status: "draft")
    get extraction_status_admin_odo_user_voice_path(@garry, voice), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal [], data["sources"]
    assert_equal false, data["all_analyzed"]
  end

  test "synthesize enqueues SynthesizeVoiceJob" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)

    assert_enqueued_with(job: SynthesizeVoiceJob) do
      post synthesize_admin_odo_user_voice_path(@garry, voice)
    end
    assert_redirected_to admin_odo_user_voice_path(@garry, voice)
  end

  test "synthesize rejects when not all analyzed" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)
    # Add the pending source to the bundle
    bundle = voice.extraction_bundle
    bundle.content_bundle_items.create!(
      content_source: content_sources(:writing_sample_pending),
      role: :writing_sample,
      position: 99
    )

    post synthesize_admin_odo_user_voice_path(@garry, voice)
    assert_redirected_to admin_odo_user_voice_path(@garry, voice)
    assert_match "Not all sources", flash[:alert]
  end

  test "remove_source deletes the bundle item" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)
    source = content_sources(:writing_sample_text)

    assert_difference "ContentBundleItem.count", -1 do
      delete remove_source_admin_odo_user_voice_path(@garry, voice), params: { source_id: source.id }
    end
  end

  # ── Source Management (Phase 3) ──

  test "toggle_source toggles included flag" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)
    source = content_sources(:writing_sample_text)
    item = voice.extraction_bundle.content_bundle_items.find_by(content_source: source)
    assert item.included, "Item should start included"

    post toggle_source_admin_odo_user_voice_path(@garry, voice),
         params: { source_id: source.id },
         as: :json
    assert_response :success

    item.reload
    assert_not item.included, "Item should be excluded after toggle"
  end

  test "toggle_source returns 422 when no extraction bundle" do
    post toggle_source_admin_odo_user_voice_path(@garry, @voice),
         params: { source_id: 1 },
         as: :json
    assert_response :unprocessable_entity
  end

  test "discover_articles enqueues DiscoverArticlesJob" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)

    assert_enqueued_with(job: DiscoverArticlesJob) do
      post discover_articles_admin_odo_user_voice_path(@garry, voice),
           params: { search_source: "exa" },
           as: :json
    end
    assert_response :success
  end

  test "resynthesize redirects when no analyzed sources" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)
    # Mark all items as not analyzed (clear metadata)
    voice.extraction_bundle.content_bundle_items.each do |item|
      item.content_source.update_column(:metadata, nil)
    end

    post resynthesize_admin_odo_user_voice_path(@garry, voice)
    assert_redirected_to admin_odo_user_voice_path(@garry, voice)
    assert_match "Select at least 1", flash[:alert]
  end

  test "resynthesize enqueues SynthesizeVoiceJob when sources analyzed" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)
    # Ensure at least one source has voice_analysis metadata
    source = voice.extraction_bundle.content_bundle_items.first.content_source
    source.update_column(:metadata, { "voice_analysis" => { "tone" => "direct" } })

    assert_enqueued_with(job: SynthesizeVoiceJob) do
      post resynthesize_admin_odo_user_voice_path(@garry, voice)
    end
    assert_redirected_to admin_odo_user_voice_path(@garry, voice)
    voice.reload
    assert_equal "synthesizing", voice.status
  end

  test "extraction_status includes discovery fields" do
    voice = writing_voices(:extracting_voice)
    voice.update_columns(user_id: @garry.id, discovery_status: "complete", discovery_results: [{ "url" => "https://example.com" }])

    get extraction_status_admin_odo_user_voice_path(@garry, voice), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "complete", data["discovery_status"]
    assert_equal 1, data["discovery_results"].length
  end

  test "extraction_status includes included flag per source" do
    voice = writing_voices(:extracting_voice)
    voice.update_column(:user_id, @garry.id)

    get extraction_status_admin_odo_user_voice_path(@garry, voice), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    data["sources"].each do |source|
      assert source.key?("included"), "Source should have included field"
    end
  end

  test "update saves writer identity fields" do
    patch admin_odo_user_voice_path(@garry, @voice), params: {
      writing_voice: {
        writer_name: "Garry Tan",
        writer_aliases_text: "GT, @garrytan",
        writer_x_username: "garrytan"
      }
    }
    assert_redirected_to admin_odo_user_voice_path(@garry, @voice)
    @voice.reload
    assert_equal "Garry Tan", @voice.writer_name
    assert_equal ["GT", "@garrytan"], @voice.writer_aliases
    assert_equal "garrytan", @voice.writer_x_username
  end
end
