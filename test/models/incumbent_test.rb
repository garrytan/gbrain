require "test_helper"

class IncumbentTest < ActiveSupport::TestCase
  # ─── Validations ────────────────────────────────────────────

  test "validates status inclusion" do
    incumbent = incumbents(:lurie_mayor)
    incumbent.status = "invalid"
    refute incumbent.valid?
  end

  test "allows nil status" do
    incumbent = incumbents(:lurie_mayor)
    incumbent.status = nil
    assert incumbent.valid?
  end

  test "valid statuses" do
    %w[active resigned recalled term_ended].each do |s|
      incumbent = incumbents(:lurie_mayor)
      incumbent.status = s
      assert incumbent.valid?, "Expected #{s} to be valid"
    end
  end

  # ─── active? ────────────────────────────────────────────────

  test "active? returns true for active status" do
    assert incumbents(:lurie_mayor).active?
  end

  test "active? returns false for non-active status" do
    incumbent = incumbents(:lurie_mayor)
    incumbent.status = "resigned"
    refute incumbent.active?
  end

  # ─── term_remaining ─────────────────────────────────────────

  test "term_remaining returns nil without term_end" do
    incumbent = incumbents(:lurie_mayor)
    incumbent.term_end = nil
    assert_nil incumbent.term_remaining
  end

  test "term_remaining returns days until term_end" do
    incumbent = incumbents(:lurie_mayor)
    # lurie_mayor has term_end 2029-01-08
    remaining = incumbent.term_remaining
    assert remaining.is_a?(Integer)
    assert remaining > 0
  end

  # ─── to_s ───────────────────────────────────────────────────

  test "to_s without district" do
    incumbent = incumbents(:lurie_mayor)
    result = incumbent.to_s
    assert_includes result, "Daniel Lurie"
    refute_includes result, "(", "Should not have district parentheses"
  end

  test "to_s with district" do
    incumbent = incumbents(:dorsey_d6)
    result = incumbent.to_s
    assert_includes result, "Matt Dorsey"
    assert_includes result, "(", "Should have district in parentheses"
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "active scope returns active incumbents" do
    active = Incumbent.active
    active.each { |i| assert_equal "active", i.status }
  end

  test "current scope returns active with future or nil term_end" do
    current = Incumbent.current
    current.each do |i|
      assert_equal "active", i.status
      assert(i.term_end.nil? || i.term_end >= Date.current)
    end
  end

  test "past scope returns incumbents with past term_end" do
    # Modify one to be past
    incumbent = incumbents(:lurie_mayor)
    incumbent.update!(term_end: 1.day.ago, status: "term_ended")

    past = Incumbent.past
    assert_includes past, incumbent
  end
end
