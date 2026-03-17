require "test_helper"

class DiscoveryNormalizerTest < ActiveSupport::TestCase
  # ── normalize_office_title ──

  test "strips California prefix" do
    result = DiscoveryNormalizer.normalize_office_title("California State Assembly")
    assert_equal "State Assembly", result[:office_title]
  end

  test "strips CA prefix" do
    result = DiscoveryNormalizer.normalize_office_title("CA State Senate")
    assert_equal "State Senate", result[:office_title]
  end

  test "extracts district number from comma-separated format" do
    result = DiscoveryNormalizer.normalize_office_title("State Assembly, District 19")
    assert_equal "State Assembly", result[:office_title]
    assert_equal 19, result[:district_number]
  end

  test "extracts district number from space-separated format" do
    result = DiscoveryNormalizer.normalize_office_title("Board of Supervisors District 2")
    assert_equal "Board of Supervisors", result[:office_title]
    assert_equal 2, result[:district_number]
  end

  test "extracts district number from state-district format" do
    result = DiscoveryNormalizer.normalize_office_title("U.S. House of Representatives CA-12")
    assert_equal "U.S. House of Representatives", result[:office_title]
    assert_equal 12, result[:district_number]
  end

  test "strips 'of California' suffix" do
    result = DiscoveryNormalizer.normalize_office_title("Governor of California")
    assert_equal "Governor", result[:office_title]
  end

  test "handles nil input" do
    result = DiscoveryNormalizer.normalize_office_title(nil)
    assert_nil result[:office_title]
    assert_nil result[:district_number]
  end

  test "handles blank input" do
    result = DiscoveryNormalizer.normalize_office_title("")
    assert_nil result[:office_title]
    assert_nil result[:district_number]
  end

  # ── normalize_candidate_name ──

  test "strips middle initials" do
    result = DiscoveryNormalizer.normalize_candidate_name("John Q. Smith")
    assert_equal "John Q. Smith", result[:full_name]
    assert_equal "John Smith", result[:normalized_name]
  end

  test "preserves first and last name" do
    result = DiscoveryNormalizer.normalize_candidate_name("Jane Doe")
    assert_equal "Jane Doe", result[:full_name]
    assert_equal "Jane Doe", result[:normalized_name]
  end

  test "handles nil candidate name" do
    result = DiscoveryNormalizer.normalize_candidate_name(nil)
    assert_nil result[:full_name]
    assert_nil result[:normalized_name]
  end

  # ── normalize_measure_id ──

  test "shortens Proposition to Prop" do
    assert_equal "Prop A", DiscoveryNormalizer.normalize_measure_id("Proposition A")
  end

  test "leaves Prop as-is" do
    assert_equal "Prop B", DiscoveryNormalizer.normalize_measure_id("Prop B")
  end

  test "leaves Measure as-is" do
    assert_equal "Measure AA", DiscoveryNormalizer.normalize_measure_id("Measure AA")
  end

  test "handles nil measure id" do
    assert_nil DiscoveryNormalizer.normalize_measure_id(nil)
  end

  # ── infer_jurisdiction_code ──

  test "returns state code for state only" do
    assert_equal "ca", DiscoveryNormalizer.infer_jurisdiction_code("CA")
  end

  test "returns combined code for state and city" do
    assert_equal "ca_sf", DiscoveryNormalizer.infer_jurisdiction_code("CA", "San Francisco")
  end

  test "uses abbreviation for known cities" do
    assert_equal "ca_la", DiscoveryNormalizer.infer_jurisdiction_code("CA", "Los Angeles")
    assert_equal "ca_oak", DiscoveryNormalizer.infer_jurisdiction_code("CA", "Oakland")
  end

  test "falls back to downcased city name" do
    assert_equal "ca_berkeley", DiscoveryNormalizer.infer_jurisdiction_code("CA", "Berkeley")
  end

  test "handles nil state" do
    assert_nil DiscoveryNormalizer.infer_jurisdiction_code(nil)
  end
end
