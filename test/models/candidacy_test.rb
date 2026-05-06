require "test_helper"

class CandidacyTest < ActiveSupport::TestCase
  # ─── Validations ────────────────────────────────────────────

  test "unique person per race" do
    existing = candidacies(:lurie_mayor_2024)
    duplicate = Candidacy.new(race: existing.race, person: existing.person)
    refute duplicate.valid?
  end

  # ─── vote_share ─────────────────────────────────────────────

  test "vote_share returns nil when final_pct is nil" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.final_pct = nil
    assert_nil candidacy.vote_share
  end

  test "vote_share returns formatted percentage" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.final_pct = 56.2
    assert_equal "56.2%", candidacy.vote_share
  end

  # ─── won? ───────────────────────────────────────────────────

  test "won? returns true when results match candidacy id" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.race.update!(results: { "winner_id" => candidacy.id })
    assert candidacy.won?
  end

  test "won? returns false when results don't match" do
    candidacy = candidacies(:farrell_mayor_2024)
    candidacy.race.update!(results: { "winner_id" => 999_999 })
    refute candidacy.won?
  end

  test "won? returns false when results is nil" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.race.update!(results: nil)
    refute candidacy.won?
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "active scope excludes withdrawn" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.update!(withdrew: true)

    refute_includes Candidacy.active, candidacy
  end

  test "incumbents scope returns incumbents only" do
    Candidacy.incumbents.each do |c|
      assert c.is_incumbent?
    end
  end

  # ─── bio_visible? ──────────────────────────────────────────

  test "bio_visible? true when bio is present" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = "A bio"
    assert candidacy.bio_visible?
  end

  test "bio_visible? false when bio is blank" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = nil
    refute candidacy.bio_visible?
  end

  # ─── to_s ───────────────────────────────────────────────────

  test "to_s returns person name for race" do
    candidacy = candidacies(:lurie_mayor_2024)
    assert_includes candidacy.to_s, "Daniel Lurie"
  end
end
