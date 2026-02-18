# Shared helpers for loading frozen API fixtures and detecting schema drift.
# Used by service tests, smoke tests, and fixture management rake tasks.
#
# Usage in tests:
#   class MyServiceTest < ActiveSupport::TestCase
#     include ApiFixtureHelpers
#     test "parses response" do
#       fixture = load_election_fixture("ca_sos/status.json")
#       ...
#     end
#   end
#
# Usage in rake tasks:
#   require_relative "../../test/support/api_fixture_helpers"
#   include ApiFixtureHelpers
module ApiFixtureHelpers
  ELECTION_FIXTURE_DIR = "test/fixtures/files/election_api"

  def load_election_fixture(path)
    full_path = Rails.root.join(ELECTION_FIXTURE_DIR, path)
    JSON.parse(File.read(full_path))
  end

  # Compare JSON structure (keys only, not values).
  # Returns array of drift descriptions. Empty = no drift.
  #
  # Example output:
  #   ["MISSING from live: .ballot-measures[].description",
  #    "NEW in live (not in fixture): .ballot-measures[].countyBreakdown"]
  def schema_diff(fixture, live)
    fixture_keys = extract_keys(fixture).sort
    live_keys = extract_keys(live).sort
    diffs = []
    (fixture_keys - live_keys).each { |k| diffs << "MISSING from live: #{k}" }
    (live_keys - fixture_keys).each { |k| diffs << "NEW in live (not in fixture): #{k}" }
    diffs
  end

  private

  # Recursively extract all key paths from a JSON structure.
  # Hash keys become dot-separated paths, arrays get [] suffix.
  def extract_keys(obj, prefix = "")
    case obj
    when Hash
      obj.flat_map { |k, v| extract_keys(v, "#{prefix}.#{k}") }
    when Array
      obj.first ? extract_keys(obj.first, "#{prefix}[]") : []
    else
      [prefix]
    end
  end
end
