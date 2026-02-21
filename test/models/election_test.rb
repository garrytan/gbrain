require "test_helper"

class ElectionTest < ActiveSupport::TestCase
  # ── to_prompt_text ──

  test "to_prompt_text includes election name and date" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    assert_includes text, "November 2024 General Election"
    assert_includes text, "November 5, 2024"
  end

  test "to_prompt_text shows countdown for future election" do
    election = elections(:november_2026)
    text = election.to_prompt_text

    assert_match(/\d+ days until election/, text)
  end

  test "to_prompt_text shows past election correctly" do
    election = elections(:november_2022)
    text = election.to_prompt_text

    assert_match(/Election was \d+ days ago/, text)
  end

  test "to_prompt_text includes endorsed candidates" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    assert_includes text, "Garry's List Endorsements"
    assert_includes text, "Daniel Lurie"
    assert_includes text, "Matt Dorsey"
  end

  test "to_prompt_text includes endorsement reasoning" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    assert_includes text, "fresh leadership"
  end

  test "to_prompt_text includes ballot measure positions" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    assert_includes text, "Ballot Measure Positions"
    assert_includes text, "Prop A"
    assert_includes text, "YES"
    assert_includes text, "Prop C"
    assert_includes text, "NO"
  end

  test "to_prompt_text excludes no_position measures from positions section" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    # Prop D has no_position, should not appear in positions section
    positioned_section = text.split("## Ballot Measure Positions").last&.split("## Races")&.first || ""
    refute_includes positioned_section, "Prop D"
  end

  test "to_prompt_text includes races with candidates" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    assert_includes text, "## Races"
    assert_includes text, "Mayor"
  end

  test "to_prompt_text without user returns all races" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    assert_includes text, "Mayor"
    assert_includes text, "District 6"
    assert_includes text, "District 8"
  end
end
