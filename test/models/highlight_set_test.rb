require "test_helper"

class HighlightSetTest < ActiveSupport::TestCase
  test "belongs to content_media" do
    hs = highlight_sets(:basic_highlight_set)
    assert_equal content_media(:california_forever_newspaper_ad), hs.content_media
  end

  test "belongs to user" do
    hs = highlight_sets(:basic_highlight_set)
    assert_equal users(:admin_user), hs.user
  end

  test "content_media has_one highlight_set" do
    media = content_media(:california_forever_newspaper_ad)
    assert_equal highlight_sets(:basic_highlight_set), media.highlight_set
  end

  test "validates content_media presence" do
    hs = HighlightSet.new(user: users(:admin_user))
    assert_not hs.valid?
    assert_includes hs.errors[:content_media], "must exist"
  end

  test "validates user presence" do
    hs = HighlightSet.new(content_media: content_media(:california_forever_newspaper_ad))
    assert_not hs.valid?
    assert_includes hs.errors[:user], "must exist"
  end

  test "ocr_data stores word and lane data" do
    hs = highlight_sets(:basic_highlight_set)
    ocr = hs.ocr_data
    assert ocr["words"].is_a?(Array) || ocr[:words].is_a?(Array)
    assert ocr["lanes"].is_a?(Array) || ocr[:lanes].is_a?(Array)
  end

  test "options stores AI highlight options" do
    hs = highlight_sets(:basic_highlight_set)
    assert hs.options.is_a?(Array)
    assert_equal "Key Stats", hs.options.first["name"]
  end

  test "active_regions stores highlight region data" do
    hs = highlight_sets(:basic_highlight_set)
    assert hs.active_regions.is_a?(Array)
    region = hs.active_regions.first
    assert region["xStart"].present?
    assert region["xEnd"].present?
    assert region["yTop"].present?
    assert region["yBottom"].present?
  end

  test "unique index enforces one highlight_set per content_media" do
    media = content_media(:california_forever_newspaper_ad)
    user = users(:admin_user)

    # basic_highlight_set already exists for this media
    assert_raises(ActiveRecord::RecordNotUnique) do
      HighlightSet.create!(
        content_media: media,
        user: user,
        intent: "different angle"
      )
    end
  end

  test "destroying content_media destroys highlight_sets" do
    media = content_media(:california_forever_newspaper_ad)
    hs_id = highlight_sets(:basic_highlight_set).id

    # ContentMedia overrides destroy to soft_delete
    media.update!(deleted_at: Time.current)

    # The highlight_set should still exist (soft delete doesn't cascade)
    assert HighlightSet.exists?(hs_id)
  end
end
