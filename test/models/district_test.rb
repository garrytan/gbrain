require "test_helper"

class DistrictTest < ActiveSupport::TestCase
  # Integration test for PostGIS queries
  # This would have caught the geography/geometry type mismatch bug

  test "containing_point query executes without PostGIS errors" do
    # Use real SF coordinates - Mission District
    lat = 37.7599
    lng = -122.4148

    # This should not raise PG::UndefinedFunction
    assert_nothing_raised do
      District.containing_point(lat, lng).to_a
    end
  end

  test "containing_point returns districts for valid SF coordinates" do
    skip "Requires district boundary data" if District.where.not(boundary: nil).count == 0

    # 560 20th St coordinates - should be in D10
    lat = 37.7608445
    lng = -122.3860644

    districts = District.containing_point(lat, lng)

    # Should find at least one district
    assert districts.any?, "Expected to find district containing point"
  end

  test "containing_point returns empty for coordinates outside SF" do
    # Oakland coordinates
    lat = 37.8044
    lng = -122.2712

    districts = District.supervisor.containing_point(lat, lng)

    assert districts.empty?, "Expected no SF supervisor districts for Oakland coordinates"
  end

  test "by_type scope filters correctly" do
    supervisor_districts = District.by_type("supervisor")
    assert supervisor_districts.all? { |d| d.district_type == "supervisor" }
  end

  test "validates district_type inclusion" do
    district = District.new(district_type: "invalid", code: "1")
    refute district.valid?
    assert_includes district.errors[:district_type], "is not included in the list"
  end

  test "validates code presence" do
    district = District.new(district_type: "supervisor", code: nil)
    refute district.valid?
    assert_includes district.errors[:code], "can't be blank"
  end
end
