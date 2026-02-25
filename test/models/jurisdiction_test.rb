require "test_helper"

class JurisdictionTest < ActiveSupport::TestCase
  # ─── Validations ────────────────────────────────────────────

  test "requires code" do
    j = Jurisdiction.new(name: "Test", code: nil)
    refute j.valid?
    assert_includes j.errors[:code], "can't be blank"
  end

  test "code must be unique" do
    j = Jurisdiction.new(name: "Duplicate", code: jurisdictions(:united_states).code)
    refute j.valid?
    assert_includes j.errors[:code], "has already been taken"
  end

  test "requires name" do
    j = Jurisdiction.new(code: "test", name: nil)
    refute j.valid?
    assert_includes j.errors[:name], "can't be blank"
  end

  test "validates jurisdiction_type inclusion" do
    j = Jurisdiction.new(code: "test", name: "Test", jurisdiction_type: "invalid")
    refute j.valid?
  end

  test "allows nil jurisdiction_type" do
    j = Jurisdiction.new(code: "test-nil", name: "Test Nil", jurisdiction_type: nil)
    assert j.valid?
  end

  # ─── to_s ───────────────────────────────────────────────────

  test "to_s returns name" do
    assert_equal "United States", jurisdictions(:united_states).to_s
  end

  # ─── full_hierarchy ─────────────────────────────────────────

  test "full_hierarchy returns single name for root" do
    assert_equal "United States", jurisdictions(:united_states).full_hierarchy
  end

  test "full_hierarchy returns parent > child" do
    assert_equal "United States > California", jurisdictions(:california).full_hierarchy
  end

  test "full_hierarchy returns full chain for grandchild" do
    assert_equal "United States > California > San Francisco", jurisdictions(:san_francisco).full_hierarchy
  end

  # ─── Type scopes ────────────────────────────────────────────

  test "federal scope" do
    federal = Jurisdiction.federal
    assert_includes federal, jurisdictions(:united_states)
    refute_includes federal, jurisdictions(:california)
  end

  test "states scope" do
    states = Jurisdiction.states
    assert_includes states, jurisdictions(:california)
    refute_includes states, jurisdictions(:united_states)
  end

  test "municipalities scope" do
    municipalities = Jurisdiction.municipalities
    assert_includes municipalities, jurisdictions(:san_francisco)
    refute_includes municipalities, jurisdictions(:california)
  end

  # ─── Parent/Children ────────────────────────────────────────

  test "parent association" do
    assert_equal jurisdictions(:united_states), jurisdictions(:california).parent
  end

  test "children association" do
    assert_includes jurisdictions(:united_states).children, jurisdictions(:california)
  end

  test "root has no parent" do
    assert_nil jurisdictions(:united_states).parent
  end
end
