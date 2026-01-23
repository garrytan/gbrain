require "test_helper"

class ApplicationHelperTest < ActionView::TestCase
  # format_district_label tests
  test "formats sf_supervisor" do
    assert_equal "SF Supervisor", format_district_label("sf_supervisor")
  end

  test "formats us_congress" do
    assert_equal "US Congress", format_district_label("us_congress")
  end

  test "formats state assembly with state prefix" do
    assert_equal "CA Assembly", format_district_label("ca_assembly")
    assert_equal "TX Assembly", format_district_label("tx_assembly")
  end

  test "formats state senate with state prefix" do
    assert_equal "CA Senate", format_district_label("ca_senate")
    assert_equal "NY Senate", format_district_label("ny_senate")
  end

  test "formats county with state prefix" do
    assert_equal "CA County", format_district_label("ca_county")
  end

  test "formats special districts" do
    assert_equal "DCCC", format_district_label("dccc")
    assert_equal "BART", format_district_label("bart")
    assert_equal "School Board", format_district_label("school_board")
    assert_equal "Oakland City Council", format_district_label("oakland_city_council")
  end

  test "handles nil and blank" do
    assert_equal "Unknown", format_district_label(nil)
    assert_equal "Unknown", format_district_label("")
  end

  test "titleizes unknown types" do
    assert_equal "Water District", format_district_label("water_district")
  end
end
