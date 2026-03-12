require "test_helper"

class CiceroDistrictServiceTest < ActiveSupport::TestCase
  # Note: These tests don't make actual API calls.
  # Integration tests with real API should be run manually with CICERO_LIVE=1

  # District type normalization tests
  test "normalizes NATIONAL_LOWER to us_congress" do
    service = CiceroDistrictService.new
    result = service.send(:normalize_district_type, "NATIONAL_LOWER", "CA")
    assert_equal "us_congress", result
  end

  test "normalizes NATIONAL_UPPER to us_senate" do
    service = CiceroDistrictService.new
    result = service.send(:normalize_district_type, "NATIONAL_UPPER", "CA")
    assert_equal "us_senate", result
  end

  test "normalizes STATE_LOWER with state prefix" do
    service = CiceroDistrictService.new

    assert_equal "ca_assembly", service.send(:normalize_district_type, "STATE_LOWER", "CA")
    assert_equal "tx_assembly", service.send(:normalize_district_type, "STATE_LOWER", "TX")
    assert_equal "ny_assembly", service.send(:normalize_district_type, "STATE_LOWER", "NY")
  end

  test "normalizes STATE_UPPER with state prefix" do
    service = CiceroDistrictService.new

    assert_equal "ca_senate", service.send(:normalize_district_type, "STATE_UPPER", "CA")
    assert_equal "tx_senate", service.send(:normalize_district_type, "STATE_UPPER", "TX")
  end

  test "normalizes COUNTY with state prefix" do
    service = CiceroDistrictService.new
    result = service.send(:normalize_district_type, "COUNTY", "CA")
    assert_equal "ca_county", result
  end

  test "normalizes LOCAL to generic key" do
    service = CiceroDistrictService.new
    result = service.send(:normalize_district_type, "LOCAL", "CA")
    assert_equal "local", result
  end

  test "normalizes SCHOOL to school_board" do
    service = CiceroDistrictService.new
    result = service.send(:normalize_district_type, "SCHOOL", "CA")
    assert_equal "school_board", result
  end

  test "handles unknown district types" do
    service = CiceroDistrictService.new
    result = service.send(:normalize_district_type, "WATER_DISTRICT", "CA")
    assert_equal "water_district", result
  end

  test "handles nil state gracefully" do
    service = CiceroDistrictService.new
    result = service.send(:normalize_district_type, "STATE_LOWER", nil)
    assert_equal "unknown_assembly", result
  end

  # Primary district determination tests
  test "determines SF supervisor as primary for SF addresses" do
    service = CiceroDistrictService.new
    districts = {
      "us_congress" => "CA-11",
      "ca_assembly" => "AD-17",
      "sf_supervisor" => "8",
      "local" => "8"
    }

    result = service.determine_primary_district(districts, city: "San Francisco", county: nil)
    assert_equal "sf_supervisor", result[:type]
    assert_equal "8", result[:code]
  end

  test "determines SF supervisor as primary from county" do
    service = CiceroDistrictService.new
    districts = {
      "us_congress" => "CA-11",
      "local" => "8"
    }

    result = service.determine_primary_district(districts, city: nil, county: "San Francisco")
    assert_equal "sf_supervisor", result[:type]
  end

  test "determines Oakland city council as primary for Oakland" do
    service = CiceroDistrictService.new
    districts = {
      "us_congress" => "CA-12",
      "ca_assembly" => "AD-18",
      "local" => "3"
    }

    result = service.determine_primary_district(districts, city: "Oakland", county: nil)
    assert_equal "oakland_city_council", result[:type]
    assert_equal "3", result[:code]
  end

  test "falls back to state assembly for other locations" do
    service = CiceroDistrictService.new
    districts = {
      "us_congress" => "TX-21",
      "tx_assembly" => "HD-47",
      "tx_senate" => "SD-14"
    }

    result = service.determine_primary_district(districts, city: "Austin", county: "Travis")
    assert_equal "tx_assembly", result[:type]
    assert_equal "HD-47", result[:code]
  end

  test "falls back to congressional if no state assembly" do
    service = CiceroDistrictService.new
    districts = {
      "us_congress" => "DC-AL"
    }

    result = service.determine_primary_district(districts, city: "Washington", county: nil)
    assert_equal "us_congress", result[:type]
    assert_equal "DC-AL", result[:code]
  end

  test "returns nil for empty districts" do
    service = CiceroDistrictService.new
    result = service.determine_primary_district({}, city: nil, county: nil)

    assert_nil result[:type]
    assert_nil result[:code]
  end

  # parse_response OCD ID extraction
  test "parse_response extracts ocd_ids from Cicero response" do
    service = CiceroDistrictService.new
    fake_response = {
      data: {
        "response" => {
          "results" => {
            "candidates" => [{
              "districts" => [
                { "district_type" => "NATIONAL_LOWER", "district_id" => "11", "state" => "CA",
                  "ocd_id" => "ocd-division/country:us/state:ca/cd:11" },
                { "district_type" => "STATE_LOWER", "district_id" => "17", "state" => "CA",
                  "ocd_id" => "ocd-division/country:us/state:ca/sldl:17" },
                { "district_type" => "LOCAL", "district_id" => "5", "state" => "CA",
                  "ocd_id" => "ocd-division/country:us/state:ca/county:san_francisco/council_district:5" }
              ],
              "y" => 37.779, "x" => -122.419,
              "match_subregion" => "San Francisco County"
            }]
          }
        }
      },
      credit_balance: 100
    }

    result = service.send(:parse_response, fake_response, "CA")

    assert_equal 3, result[:ocd_ids].length
    assert_includes result[:ocd_ids], "ocd-division/country:us/state:ca/cd:11"
    assert_includes result[:ocd_ids], "ocd-division/country:us/state:ca/sldl:17"
    assert_includes result[:ocd_ids], "ocd-division/country:us/state:ca/county:san_francisco/council_district:5"
    # Legacy keys still populated
    assert_equal "11", result[:districts]["us_congress"]
    assert_equal "17", result[:districts]["ca_assembly"]
    assert_equal "San Francisco", result[:county]
  end

  test "parse_response deduplicates ocd_ids" do
    service = CiceroDistrictService.new
    fake_response = {
      data: {
        "response" => {
          "results" => {
            "candidates" => [{
              "districts" => [
                { "district_type" => "STATE_EXEC", "district_id" => "CA", "state" => "CA",
                  "ocd_id" => "ocd-division/country:us/state:ca" },
                { "district_type" => "NATIONAL_UPPER", "district_id" => "CA", "state" => "CA",
                  "ocd_id" => "ocd-division/country:us/state:ca" }
              ],
              "y" => 37.779, "x" => -122.419
            }]
          }
        }
      },
      credit_balance: 100
    }

    result = service.send(:parse_response, fake_response, "CA")
    assert_equal 1, result[:ocd_ids].length
    assert_equal "ocd-division/country:us/state:ca", result[:ocd_ids].first
  end

  # Error class tests
  test "defines CiceroError base class" do
    assert_kind_of Class, CiceroDistrictService::CiceroError
    assert CiceroDistrictService::CiceroError < StandardError
  end

  test "defines RateLimitError subclass" do
    assert CiceroDistrictService::RateLimitError < CiceroDistrictService::CiceroError
  end

  test "defines AuthenticationError subclass" do
    assert CiceroDistrictService::AuthenticationError < CiceroDistrictService::CiceroError
  end

  # Constructor tests
  test "raises AuthenticationError when no API key available" do
    # Skip if credentials are configured (can't easily stub in minitest without mocha)
    skip "Credentials configured" if Rails.application.credentials.dig(:cicero, :api_key)

    original_env_key = ENV["CICERO_API_KEY"]
    ENV["CICERO_API_KEY"] = nil

    assert_raises(CiceroDistrictService::AuthenticationError) do
      CiceroDistrictService.new
    end
  ensure
    ENV["CICERO_API_KEY"] = original_env_key
  end

  test "accepts API key as parameter" do
    # Should not raise when key provided as parameter, regardless of credentials/ENV
    assert_nothing_raised do
      CiceroDistrictService.new(api_key: "test_key")
    end
  end

  # Live API tests (only run with CICERO_LIVE=1)
  if ENV["CICERO_LIVE"] == "1"
    test "live: looks up San Francisco address" do
      service = CiceroDistrictService.new
      result = service.lookup_address("1 Dr Carlton B Goodlett Pl", city: "San Francisco", state: "CA")

      assert result.present?
      assert result[:lat].present?
      assert result[:lng].present?
      assert result[:districts]["us_congress"].present?
      assert result[:districts].keys.any? { |k| k.end_with?("_assembly") }
    end

    test "live: looks up Oakland address" do
      service = CiceroDistrictService.new
      result = service.lookup_address("1 Frank H Ogawa Plaza", city: "Oakland", state: "CA")

      assert result.present?
      assert result[:county].present?
    end

    test "live: looks up Austin TX address" do
      service = CiceroDistrictService.new
      result = service.lookup_address("500 Congress Ave", city: "Austin", state: "TX")

      assert result.present?
      assert result[:districts]["us_congress"].present?
      assert result[:districts]["tx_assembly"].present? || result[:districts].keys.any? { |k| k.include?("texas") }
    end

    test "live: checks API credits" do
      service = CiceroDistrictService.new
      credits = service.check_credits

      assert credits.is_a?(Integer) || credits.nil?
    end
  end
end
