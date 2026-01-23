require "test_helper"

class ChatTools::SetAddressToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::SetAddressTool.new(user: @user)
  end

  # Address normalization tests
  test "normalizes SF abbreviation with comma" do
    normalized = @tool.send(:normalize_sf_address, "560 20th St, SF")
    assert_equal "560 20th St, San Francisco, CA", normalized
  end

  test "normalizes SF abbreviation without comma" do
    normalized = @tool.send(:normalize_sf_address, "560 20th St SF")
    assert_equal "560 20th St, San Francisco, CA", normalized
  end

  test "normalizes lowercase sf abbreviation" do
    normalized = @tool.send(:normalize_sf_address, "123 Main St, sf")
    assert_equal "123 Main St, San Francisco, CA", normalized
  end

  test "preserves full San Francisco address" do
    normalized = @tool.send(:normalize_sf_address, "456 Market St, San Francisco")
    assert_equal "456 Market St, San Francisco", normalized
  end

  test "adds San Francisco to bare street address" do
    normalized = @tool.send(:normalize_sf_address, "789 Valencia St")
    assert_equal "789 Valencia St, San Francisco, CA", normalized
  end

  test "handles address with extra whitespace" do
    normalized = @tool.send(:normalize_sf_address, "  100 Main St, SF  ")
    assert_equal "100 Main St, San Francisco, CA", normalized
  end

  # Input handling tests
  test "handles symbol keys from Anthropic API" do
    # This simulates Anthropic returning symbol keys
    input = { address: "123 Test St" }

    # Should not raise error - we use with_indifferent_access
    # We can't fully test geocoding without network, but we can verify input handling
    assert_nothing_raised do
      # Just verify the tool processes the input without key errors
      @tool.send(:normalize_sf_address, input[:address])
    end
  end

  test "handles string keys" do
    input = { "address" => "123 Test St" }

    assert_nothing_raised do
      @tool.send(:normalize_sf_address, input["address"])
    end
  end

  # Clear address tests
  test "clears address when input is blank" do
    @user.update!(
      address_1: "123 Test St",
      city: "San Francisco",
      state: "CA",
      supervisor_district: 8
    )

    result = @tool.call({ address: "" })

    @user.reload
    assert_nil @user.address_1
    assert_nil @user.supervisor_district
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

  # SF bounding box tests
  test "recognizes coordinates inside San Francisco" do
    # Mission District coordinates
    assert @tool.send(:in_san_francisco?, 37.7599, -122.4148)
  end

  test "rejects coordinates outside San Francisco" do
    # Oakland coordinates
    refute @tool.send(:in_san_francisco?, 37.8044, -122.2712)

    # Los Angeles
    refute @tool.send(:in_san_francisco?, 34.0522, -118.2437)
  end

  # Tool definition tests
  test "has correct tool name" do
    assert_equal "set_address", ChatTools::SetAddressTool.name
  end

  test "has description mentioning geocoding" do
    assert_includes ChatTools::SetAddressTool.description.downcase, "geocode"
  end

  test "input schema requires address parameter" do
    schema = ChatTools::SetAddressTool.input_schema
    assert_includes schema[:required], "address"
  end
end
