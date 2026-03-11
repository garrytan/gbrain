require "test_helper"

class Admin::HighlighterControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─────────────────────────────────────────────────
  # Show
  # ─────────────────────────────────────────────────

  test "show renders highlighter page" do
    get admin_highlighter_path
    assert_response :success
    assert_match "Highlighter", response.body
    assert_match "highlighter-root", response.body
  end

  test "show with highlight_set_id passes data attribute" do
    hs = highlight_sets(:basic_highlight_set)
    get admin_highlighter_path(highlight_set_id: hs.id)
    assert_response :success
    assert_match "data-highlight-set-id=\"#{hs.id}\"", response.body
  end

  # ─────────────────────────────────────────────────
  # OCR
  # ─────────────────────────────────────────────────

  test "ocr creates ContentMedia and HighlightSet" do
    # Create a small test PNG (1x1 pixel)
    png_data = create_test_png

    assert_difference ["ContentMedia.unscoped.count", "HighlightSet.count"], 1 do
      post ocr_admin_highlighter_path, params: {
        file: fixture_file_upload_from_string(png_data, "test.png", "image/png")
      }
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["highlight_set_id"].present?
    assert json["content_media_id"].present?
    assert json["words"].is_a?(Array)
    assert json["lanes"].is_a?(Array)
  end

  test "ocr rejects non-image files" do
    post ocr_admin_highlighter_path, params: {
      file: fixture_file_upload_from_string("not an image", "test.txt", "text/plain")
    }
    assert_response :unprocessable_entity
    assert_match "Invalid file type", JSON.parse(response.body)["error"]
  end

  test "ocr rejects missing file and content_media_id" do
    post ocr_admin_highlighter_path, as: :json
    assert_response :unprocessable_entity
    assert_match "No file or content_media_id provided", JSON.parse(response.body)["error"]
  end

  test "ocr with content_media_id creates HighlightSet for existing media" do
    media = content_media(:california_forever_newspaper_ad)

    # Stub file download and Vision OCR
    mock_inner_blob = mock("inner_blob")
    mock_inner_blob.stubs(:key).returns("test-key")

    mock_blob = mock("blob")
    mock_blob.stubs(:download).returns(create_test_png)
    mock_blob.stubs(:attached?).returns(true)
    mock_blob.stubs(:blob).returns(mock_inner_blob)
    ContentMedia.any_instance.stubs(:attached_file).returns(mock_blob)

    # Destroy existing highlight_set if any (from fixtures)
    media.highlight_set&.destroy

    assert_difference "HighlightSet.count", 1 do
      post ocr_admin_highlighter_path, params: { content_media_id: media.id }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["highlight_set_id"].present?
    assert_equal media.id, json["content_media_id"]
  end

  test "ocr with content_media_id reuses existing HighlightSet" do
    hs = highlight_sets(:basic_highlight_set)
    media = hs.content_media

    # Stub attached_file so the controller doesn't reject with "no attached file"
    mock_inner_blob = mock("inner_blob")
    mock_inner_blob.stubs(:key).returns("test-key")

    mock_blob = mock("blob")
    mock_blob.stubs(:attached?).returns(true)
    mock_blob.stubs(:blob).returns(mock_inner_blob)
    ContentMedia.any_instance.stubs(:attached_file).returns(mock_blob)

    assert_no_difference "HighlightSet.count" do
      post ocr_admin_highlighter_path, params: { content_media_id: media.id }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal hs.id, json["highlight_set_id"]
  end

  test "ocr with invalid content_media_id returns 422" do
    post ocr_admin_highlighter_path, params: { content_media_id: 999999 }, as: :json
    assert_response :unprocessable_entity
    assert_match "Media not found", JSON.parse(response.body)["error"]
  end

  test "ocr with content_media_id having no attached file returns 422" do
    media = ContentMedia.create!(
      content_source: content_sources(:garry_tweet),
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/no-file.jpg"
    )

    # Ensure no attached file
    mock_blob = mock("blob")
    mock_blob.stubs(:attached?).returns(false)
    ContentMedia.any_instance.stubs(:attached_file).returns(mock_blob)

    post ocr_admin_highlighter_path, params: { content_media_id: media.id }, as: :json
    assert_response :unprocessable_entity
    assert_match "no attached file", JSON.parse(response.body)["error"]
  end

  # ─────────────────────────────────────────────────
  # Analyze
  # ─────────────────────────────────────────────────

  test "analyze returns AI highlight options" do
    hs = highlight_sets(:basic_highlight_set)

    # Stub the file download for ContentMedia
    mock_blob = mock("blob")
    mock_blob.stubs(:download).returns(create_test_png)
    mock_blob.stubs(:content_type).returns("image/png")
    mock_blob.stubs(:attached?).returns(true)
    ContentMedia.any_instance.stubs(:attached_file).returns(mock_blob)

    # Stub Claude response
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "propose_highlights",
        input: {
          options: [
            { name: "Key Stats", description: "Numbers", word_indices: [0] },
            { name: "Claims", description: "Policy claims", word_indices: [1] }
          ]
        }
      }]
    })

    post analyze_admin_highlighter_path, params: {
      highlight_set_id: hs.id,
      intent: "highlight key statistics"
    }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 2, json["options"].size
    assert_equal "Key Stats", json["options"][0]["name"]

    # Verify HighlightSet was updated
    hs.reload
    assert_equal "highlight key statistics", hs.intent
    assert_equal 2, hs.options.size
  end

  test "analyze requires intent" do
    hs = highlight_sets(:basic_highlight_set)

    post analyze_admin_highlighter_path, params: {
      highlight_set_id: hs.id
    }, as: :json

    assert_response :unprocessable_entity
    assert_match "Intent is required", JSON.parse(response.body)["error"]
  end

  test "analyze returns 404 for invalid highlight_set_id" do
    post analyze_admin_highlighter_path, params: {
      highlight_set_id: 999999,
      intent: "test"
    }, as: :json

    assert_response :not_found
  end

  # ─────────────────────────────────────────────────
  # Save Regions
  # ─────────────────────────────────────────────────

  test "save_regions updates highlight set" do
    hs = highlight_sets(:basic_highlight_set)
    regions = [
      { laneIndex: 0, xStart: 0.1, xEnd: 0.5, yTop: 0.08, yBottom: 0.17 },
      { laneIndex: 0, xStart: 0.6, xEnd: 0.9, yTop: 0.08, yBottom: 0.17 }
    ]

    post save_regions_admin_highlighter_path, params: {
      highlight_set_id: hs.id,
      active_regions: regions,
      active_option_index: 1
    }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["saved"]

    hs.reload
    assert_equal 2, hs.active_regions.size
    assert_equal 1, hs.active_option_index
  end

  # ─────────────────────────────────────────────────
  # Composite
  # ─────────────────────────────────────────────────

  test "composite attaches composited_file to HighlightSet" do
    hs = highlight_sets(:basic_highlight_set)

    # Stub the compositor
    HighlightCompositor.any_instance.stubs(:generate).returns(create_test_png)

    assert_no_difference "ContentMedia.unscoped.count" do
      post composite_admin_highlighter_path, params: {
        highlight_set_id: hs.id
      }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal hs.id, json["highlight_set_id"]
    assert json["url"].present?

    # Verify composited_file is attached
    hs.reload
    assert hs.composited_file.attached?
  end

  test "composite replaces existing composited_file on re-composite" do
    hs = highlight_sets(:basic_highlight_set)

    HighlightCompositor.any_instance.stubs(:generate).returns(create_test_png)

    # First composite
    post composite_admin_highlighter_path, params: { highlight_set_id: hs.id }, as: :json
    assert_response :success
    hs.reload
    first_blob_id = hs.composited_file.blob.id

    # Second composite (replaces)
    post composite_admin_highlighter_path, params: { highlight_set_id: hs.id }, as: :json
    assert_response :success
    hs.reload
    assert hs.composited_file.attached?
    assert_not_equal first_blob_id, hs.composited_file.blob.id
  end

  test "composite rejects empty regions" do
    hs = highlight_sets(:basic_highlight_set)
    hs.update!(active_regions: [])

    post composite_admin_highlighter_path, params: {
      highlight_set_id: hs.id
    }, as: :json

    assert_response :unprocessable_entity
    assert_match "No highlight regions", JSON.parse(response.body)["error"]
  end

  # ─────────────────────────────────────────────────
  # Show highlight set (re-edit)
  # ─────────────────────────────────────────────────

  test "show_highlight_set returns full data for re-editing" do
    hs = highlight_sets(:basic_highlight_set)

    mock_blob = mock("blob")
    mock_blob.stubs(:attached?).returns(true)
    ContentMedia.any_instance.stubs(:attached_file).returns(mock_blob)
    ContentMedia.any_instance.stubs(:public_url).returns("https://cdn.example.com/test.png")

    get admin_highlight_set_path(hs)

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal hs.id, json["highlight_set_id"]
    assert_equal hs.intent, json["intent"]
    assert json["words"].is_a?(Array)
    assert json["options"].is_a?(Array)
    assert json["active_regions"].is_a?(Array)
  end

  # ─────────────────────────────────────────────────
  # Download
  # ─────────────────────────────────────────────────

  test "download streams composited image as attachment" do
    hs = highlight_sets(:basic_highlight_set)
    png_data = create_test_png

    # Attach a composited file
    hs.composited_file.attach(
      io: StringIO.new(png_data),
      filename: "highlighted-#{hs.id}.png",
      content_type: "image/png"
    )

    get download_admin_highlighter_path(highlight_set_id: hs.id)

    assert_response :success
    assert_equal "image/png", response.content_type
    assert_match "attachment", response.headers["Content-Disposition"]
    assert_match "highlighted-#{hs.id}.png", response.headers["Content-Disposition"]
  end

  test "download redirects when no composited file" do
    hs = highlight_sets(:basic_highlight_set)
    # Ensure no composited file attached
    hs.composited_file.purge if hs.composited_file.attached?

    get download_admin_highlighter_path(highlight_set_id: hs.id)

    assert_response :redirect
  end

  test "download redirects for invalid highlight_set_id" do
    get download_admin_highlighter_path(highlight_set_id: 999999)

    assert_response :redirect
  end

  # ─────────────────────────────────────────────────
  # Destroy
  # ─────────────────────────────────────────────────

  test "destroy_highlight_set deletes record" do
    hs = highlight_sets(:basic_highlight_set)

    assert_difference "HighlightSet.count", -1 do
      delete admin_highlight_set_path(hs)
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["deleted"]
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.session] = Current.session.id
      cookies[CookieNames.session.to_s] = cookie_jar[CookieNames.session]

      if user.admin?
        cookie_jar.signed[CookieNames.admin] = user.id
        cookies[CookieNames.admin.to_s] = cookie_jar[CookieNames.admin]
      else
        cookies.delete(CookieNames.admin.to_s)
      end
    end
  end

  # Generate a valid 2x2 red PNG via ImageMagick (v7 "magick" or v6 "convert")
  def create_test_png
    f = Tempfile.new(["test", ".png"])
    unless system("magick", "-size", "2x2", "xc:red", f.path)
      system("convert", "-size", "2x2", "xc:red", f.path)
    end
    data = File.binread(f.path)
    f.unlink
    data
  end

  def fixture_file_upload_from_string(data, filename, content_type)
    file = Tempfile.new([File.basename(filename, ".*"), File.extname(filename)])
    file.binmode
    file.write(data)
    file.rewind
    Rack::Test::UploadedFile.new(file.path, content_type, true)
  end
end
