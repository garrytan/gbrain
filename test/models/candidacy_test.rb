require "test_helper"

class CandidacyTest < ActiveSupport::TestCase
  # ─── Validations ────────────────────────────────────────────

  test "unique person per race" do
    existing = candidacies(:lurie_mayor_2024)
    duplicate = Candidacy.new(race: existing.race, person: existing.person)
    refute duplicate.valid?
  end

  # ─── Enum ───────────────────────────────────────────────────

  test "gl_endorsement enum values" do
    assert_equal({ "endorsed" => 0, "not_endorsed" => 1, "no_position" => 2 }, Candidacy.gl_endorsements)
  end

  test "endorsed candidacy has gl_endorsement_endorsed?" do
    candidacy = candidacies(:lurie_mayor_2024)
    assert candidacy.gl_endorsement_endorsed?
  end

  test "not_endorsed candidacy" do
    candidacy = candidacies(:farrell_mayor_2024)
    assert candidacy.gl_endorsement_not_endorsed?
  end

  # ─── endorsed? ──────────────────────────────────────────────

  test "endorsed? returns true for endorsed" do
    assert candidacies(:lurie_mayor_2024).endorsed?
  end

  test "endorsed? returns false for not_endorsed" do
    refute candidacies(:farrell_mayor_2024).endorsed?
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

  test "endorsed scope returns endorsed only" do
    endorsed_ids = Candidacy.endorsed.pluck(:id)
    assert_includes endorsed_ids, candidacies(:lurie_mayor_2024).id
    refute_includes endorsed_ids, candidacies(:farrell_mayor_2024).id
  end

  test "incumbents scope returns incumbents only" do
    Candidacy.incumbents.each do |c|
      assert c.is_incumbent?
    end
  end

  # ─── bio_visible? ──────────────────────────────────────────

  test "bio_visible? true when bio_status is nil (legacy)" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = "A bio"
    candidacy.bio_status = nil
    assert candidacy.bio_visible?
  end

  test "bio_visible? true when bio_status is approved" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = "A bio"
    candidacy.bio_status = "approved"
    assert candidacy.bio_visible?
  end

  test "bio_visible? false when bio_status is generated" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = "A bio"
    candidacy.bio_status = "generated"
    refute candidacy.bio_visible?
  end

  test "bio_visible? false when bio_status is pending" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = "A bio"
    candidacy.bio_status = "pending"
    refute candidacy.bio_visible?
  end

  test "bio_visible? false when bio_status is failed" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = "A bio"
    candidacy.bio_status = "failed"
    refute candidacy.bio_visible?
  end

  test "bio_visible? false when bio is blank" do
    candidacy = candidacies(:lurie_mayor_2024)
    candidacy.bio = nil
    candidacy.bio_status = "approved"
    refute candidacy.bio_visible?
  end

  # ─── to_s ───────────────────────────────────────────────────

  test "to_s returns person name for race" do
    candidacy = candidacies(:lurie_mayor_2024)
    assert_includes candidacy.to_s, "Daniel Lurie"
  end
end
