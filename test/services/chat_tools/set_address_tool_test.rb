require "test_helper"

class ChatTools::SetAddressToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::SetAddressTool.new(user: @user)
    @geocode_service = AddressGeocodeService.new
  end

  # Address normalization tests (moved to AddressGeocodeService)
  test "normalizes SF abbreviation with comma" do
    normalized = @geocode_service.send(:normalize_address, "560 20th St, SF")
    assert_equal "560 20th St, San Francisco, CA", normalized
  end

  test "normalizes SF abbreviation without comma" do
    normalized = @geocode_service.send(:normalize_address, "560 20th St SF")
    assert_equal "560 20th St, San Francisco, CA", normalized
  end

  test "normalizes lowercase sf abbreviation" do
    normalized = @geocode_service.send(:normalize_address, "123 Main St, sf")
    assert_equal "123 Main St, San Francisco, CA", normalized
  end

  test "preserves full San Francisco address" do
    normalized = @geocode_service.send(:normalize_address, "456 Market St, San Francisco")
    assert_equal "456 Market St, San Francisco", normalized
  end

  test "adds San Francisco to bare street address" do
    normalized = @geocode_service.send(:normalize_address, "789 Valencia St")
    assert_equal "789 Valencia St, San Francisco, CA", normalized
  end

  test "handles address with extra whitespace" do
    normalized = @geocode_service.send(:normalize_address, "  100 Main St, SF  ")
    assert_equal "100 Main St, San Francisco, CA", normalized
  end

  test "preserves non-SF addresses with state" do
    normalized = @geocode_service.send(:normalize_address, "123 Congress Ave, Austin, TX")
    assert_equal "123 Congress Ave, Austin, TX", normalized
  end

  # Address parsing tests (moved to AddressGeocodeService)
  test "parses full address with city and state" do
    parsed = @geocode_service.send(:parse_address_parts, "123 Main St, San Francisco, CA 94102")
    assert_equal "123 Main St", parsed[:street]
    assert_equal "San Francisco", parsed[:city]
    assert_equal "CA", parsed[:state]
  end

  test "parses address with just city and state" do
    parsed = @geocode_service.send(:parse_address_parts, "456 Market St, Oakland, CA")
    assert_equal "456 Market St", parsed[:street]
    assert_equal "Oakland", parsed[:city]
    assert_equal "CA", parsed[:state]
  end

  test "parses address with state only" do
    parsed = @geocode_service.send(:parse_address_parts, "789 Valencia St, CA")
    assert_equal "789 Valencia St", parsed[:street]
    assert_equal "CA", parsed[:state]
  end

  # Input handling tests
  test "handles symbol keys from Anthropic API" do
    input = { address: "123 Test St" }

    assert_nothing_raised do
      @geocode_service.send(:normalize_address, input[:address])
    end
  end

  test "handles string keys" do
    input = { "address" => "123 Test St" }

    assert_nothing_raised do
      @geocode_service.send(:normalize_address, input["address"])
    end
  end

  # Clear address tests
  test "clears address when input is blank" do
    @user.update!(
      address_1: "123 Test St",
      city: "San Francisco",
      state: "CA",
      supervisor_district: 8,
      primary_district_type: "sf_supervisor",
      primary_district_code: "8"
    )

    result = @tool.call({ address: "" })

    @user.reload
    assert_nil @user.address_1
    assert_nil @user.supervisor_district
    assert_nil @user.primary_district_type
    assert_nil @user.primary_district_code
    assert_includes result, "cleared"
  end

  test "clears address when input is nil" do
    @user.update!(
      address_1: "123 Test St",
      supervisor_district: 8
    )

    result = @tool.call({ address: nil })

    @user.reload
    assert_nil @user.address_1
    assert_nil @user.supervisor_district
  end

  test "archives location to history when clearing address" do
    @user.update!(
      address_1: "123 Test St",
      city: "San Francisco",
      state: "CA",
      latitude: 37.76,
      longitude: -122.42,
      supervisor_district: 8,
      primary_district_type: "sf_supervisor",
      primary_district_code: "8",
      districts: { "sf_supervisor" => "8" },
      location_history: []
    )

    @tool.call({ address: "" })

    @user.reload
    assert_equal 1, @user.location_history.length
    assert_equal "address_cleared", @user.location_history.first["reason"]
    assert_equal "123 Test St, San Francisco, CA", @user.location_history.first["address"]
  end

  # Location history tests
  test "archives current location when address changes" do
    @user.update!(
      address_1: "100 Old St",
      city: "San Francisco",
      state: "CA",
      latitude: 37.76,
      longitude: -122.42,
      supervisor_district: 5,
      primary_district_type: "sf_supervisor",
      primary_district_code: "5",
      districts: { "sf_supervisor" => "5" },
      location_history: []
    )

    # Simulate what happens when address changes (we'll test the method directly)
    @tool.send(:archive_current_location, reason: "user_move")

    @user.reload
    assert_equal 1, @user.location_history.length
    history_entry = @user.location_history.first

    assert_equal "user_move", history_entry["reason"]
    assert_equal "100 Old St, San Francisco, CA", history_entry["address"]
    assert_in_delta 37.76, history_entry["lat"].to_f, 0.001
    assert_in_delta(-122.42, history_entry["lng"].to_f, 0.001)
    assert_equal "sf_supervisor", history_entry["primary_district_type"]
  end

  test "limits location history to 10 entries" do
    # Set up user with 10 existing history entries
    existing_history = 10.times.map do |i|
      {
        "effective_date" => (Date.current - i.days).iso8601,
        "reason" => "test",
        "address" => "#{i} Old St, SF, CA"
      }
    end

    @user.update!(
      address_1: "New Address",
      city: "San Francisco",
      state: "CA",
      latitude: 37.76,
      longitude: -122.42,
      location_history: existing_history
    )

    # Archive should add new entry but keep only 10 total
    @tool.send(:archive_current_location, reason: "user_move")

    @user.reload
    assert_equal 10, @user.location_history.length
    assert_equal "user_move", @user.location_history.first["reason"]
    assert_equal "New Address, San Francisco, CA", @user.location_history.first["address"]
  end

  # Address change detection tests
  test "detects address change when coordinates differ significantly" do
    @user.update!(
      address_1: "100 Test St",
      latitude: 37.76,
      longitude: -122.42
    )

    # New location more than 0.001 degrees away (~100m)
    result = { lat: 37.77, lng: -122.43 }
    assert @tool.send(:address_changed?, result)
  end

  test "does not detect change for small coordinate differences" do
    @user.update!(
      address_1: "100 Test St",
      latitude: 37.76,
      longitude: -122.42
    )

    # New location within 0.001 degrees
    result = { lat: 37.7605, lng: -122.4205 }
    refute @tool.send(:address_changed?, result)
  end

  test "detects change when no previous coordinates" do
    @user.update!(
      address_1: "100 Test St",
      latitude: nil,
      longitude: nil
    )

    result = { lat: 37.76, lng: -122.42 }
    assert @tool.send(:address_changed?, result)
  end

  test "no change when no previous address" do
    @user.update!(address_1: nil)

    result = { lat: 37.76, lng: -122.42 }
    refute @tool.send(:address_changed?, result)
  end

  # SF bounding box tests (moved to AddressGeocodeService)
  test "recognizes coordinates inside San Francisco" do
    # Mission District coordinates
    assert @geocode_service.send(:in_san_francisco?, 37.7599, -122.4148)
  end

  test "rejects coordinates outside San Francisco" do
    # Oakland coordinates
    refute @geocode_service.send(:in_san_francisco?, 37.8044, -122.2712)

    # Los Angeles
    refute @geocode_service.send(:in_san_francisco?, 34.0522, -118.2437)
  end

  # District label formatting tests
  test "formats sf_supervisor district label" do
    label = @tool.send(:format_district_label, "sf_supervisor")
    assert_equal "SF Supervisor District", label
  end

  test "formats state assembly district label" do
    label = @tool.send(:format_district_label, "ca_assembly")
    assert_equal "CA Assembly District", label
  end

  test "formats state senate district label" do
    label = @tool.send(:format_district_label, "tx_senate")
    assert_equal "TX State Senate District", label
  end

  # Tool definition tests
  test "has correct tool name" do
    assert_equal "set_address", ChatTools::SetAddressTool.name
  end

  test "has description mentioning geocoding" do
    assert_includes ChatTools::SetAddressTool.description.downcase, "geocode"
  end

  test "description mentions support for US addresses" do
    assert_includes ChatTools::SetAddressTool.description.downcase, "us addresses"
  end

  test "input schema requires address parameter" do
    schema = ChatTools::SetAddressTool.input_schema
    assert_includes schema[:required], "address"
  end
end
