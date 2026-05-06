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

  test "to_prompt_text includes ballot measures with partner-org positions" do
    election = elections(:november_2024)
    measure = ballot_measures(:prop_a_2024)
    measure.update!(endorsements: [
      { "org_id" => 1, "org_name" => "GrowSF", "position" => "yes" },
      { "org_id" => 2, "org_name" => "SPUR",   "position" => "no" }
    ])
    text = election.to_prompt_text

    assert_includes text, "## Ballot Measures"
    assert_includes text, "Prop A"
    assert_includes text, "YES: GrowSF"
    assert_includes text, "NO: SPUR"
  end

  test "to_prompt_text lists measures even without partner-org positions" do
    election = elections(:november_2024)
    text = election.to_prompt_text

    # All measures show up under the header, with or without positions.
    assert_includes text, "## Ballot Measures"
    assert_includes text, "Prop A"
    assert_includes text, "Prop D"  # no positions, but still listed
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
