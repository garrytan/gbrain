# frozen_string_literal: true

require "test_helper"

class WritingVoiceTest < ActiveSupport::TestCase
  test "valid with required fields" do
    voice = WritingVoice.new(
      user: users(:admin_user),
      name: "Test Voice",
      status: "draft"
    )
    assert voice.valid?
  end

  test "requires name" do
    voice = WritingVoice.new(user: users(:admin_user), status: "draft")
    assert_not voice.valid?
    assert_includes voice.errors[:name], "can't be blank"
  end

  test "validates status inclusion" do
    voice = WritingVoice.new(user: users(:admin_user), name: "Test", status: "bogus")
    assert_not voice.valid?
    assert_includes voice.errors[:status], "is not included in the list"
  end

  test "active voice requires voice_dna schema" do
    voice = WritingVoice.new(
      user: users(:admin_user),
      name: "Test",
      status: "active",
      voice_dna: {}
    )
    assert_not voice.valid?
    assert voice.errors[:voice_dna].any? { |e| e.include?("core_energy") }
  end

  test "active voice valid with required voice_dna keys" do
    voice = WritingVoice.new(
      user: users(:admin_user),
      name: "Test",
      status: "active",
      voice_dna: {
        "core_energy" => "Direct",
        "tonal_signature" => "Sharp",
        "rhythm" => "Punchy"
      }
    )
    assert voice.valid?
  end

  test "draft voice does not require voice_dna keys" do
    voice = WritingVoice.new(
      user: users(:admin_user),
      name: "Test",
      status: "draft",
      voice_dna: {}
    )
    assert voice.valid?
  end

  test "primary_for finds active primary voice" do
    voice = writing_voices(:garry_voice)
    assert_equal voice, WritingVoice.primary_for(users(:garry_tan))
  end

  test "primary_for returns nil when no voice exists" do
    assert_nil WritingVoice.primary_for(users(:regular_user))
  end

  test "primary_for returns nil for nil user" do
    assert_nil WritingVoice.primary_for(nil)
  end

  test "only one primary per user" do
    second = WritingVoice.new(
      user: users(:garry_tan),
      name: "Second Voice",
      status: "active",
      is_primary: true,
      voice_dna: { "core_energy" => "X", "tonal_signature" => "Y", "rhythm" => "Z" }
    )
    assert_not second.valid?
    assert_includes second.errors[:is_primary], "another primary voice already exists for this user"
  end

  test "activate! sets status to active" do
    voice = writing_voices(:draft_voice)
    voice.voice_dna = { "core_energy" => "X", "tonal_signature" => "Y", "rhythm" => "Z" }
    voice.activate!
    assert_equal "active", voice.reload.status
  end

  test "archive! sets status and clears primary" do
    voice = writing_voices(:garry_voice)
    voice.archive!
    assert_equal "archived", voice.reload.status
    assert_not voice.is_primary
  end

  test "has paper_trail" do
    voice = writing_voices(:garry_voice)
    assert voice.respond_to?(:versions)
  end
end
