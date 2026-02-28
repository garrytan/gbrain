require "test_helper"

class GeoipServiceTest < ActiveSupport::TestCase
  setup do
    GeoipService.reset!
  end

  teardown do
    GeoipService.reset!
  end

  test "lookup returns nil for blank IP" do
    assert_nil GeoipService.lookup(nil)
    assert_nil GeoipService.lookup("")
  end

  test "lookup returns nil when database is unavailable" do
    # Force db_available? to false
    GeoipService.instance_variable_set(:@db_available, false)
    assert_nil GeoipService.lookup("8.8.8.8")
  end

  test "lookup returns nil for private/loopback IPs when DB exists" do
    skip "GeoIP database not available" unless GeoipService.db_available?

    assert_nil GeoipService.lookup("127.0.0.1")
    assert_nil GeoipService.lookup("192.168.1.1")
    assert_nil GeoipService.lookup("10.0.0.1")
  end

  test "lookup returns location hash for known public IP when DB exists" do
    skip "GeoIP database not available" unless GeoipService.db_available?

    result = GeoipService.lookup("8.8.8.8")
    assert_not_nil result
    assert result.key?(:latitude)
    assert result.key?(:longitude)
    assert result.key?(:city)
    assert result.key?(:country)
    assert_equal "US", result[:country]
  end

  test "lookup handles exceptions gracefully" do
    GeoipService.instance_variable_set(:@db_available, true)
    fake_db = stub(lookup: nil)
    fake_db.stubs(:lookup).raises(StandardError, "corrupt database")
    GeoipService.instance_variable_set(:@db, fake_db)

    # Should return nil and not raise
    assert_nil GeoipService.lookup("8.8.8.8")
  ensure
    GeoipService.reset!
  end

  test "db_available? returns false when file does not exist" do
    GeoipService.reset!
    # Temporarily override DB_PATH
    original_path = GeoipService::DB_PATH
    GeoipService.send(:remove_const, :DB_PATH) if GeoipService.const_defined?(:DB_PATH)
    GeoipService.const_set(:DB_PATH, Rails.root.join("db/data/nonexistent.mmdb"))

    assert_equal false, GeoipService.db_available?
  ensure
    GeoipService.send(:remove_const, :DB_PATH) if GeoipService.const_defined?(:DB_PATH)
    GeoipService.const_set(:DB_PATH, original_path)
    GeoipService.reset!
  end

  test "reset! clears cached state" do
    GeoipService.instance_variable_set(:@db_available, true)
    GeoipService.instance_variable_set(:@db, "fake_db")

    GeoipService.reset!

    assert_nil GeoipService.instance_variable_get(:@db_available)
    assert_nil GeoipService.instance_variable_get(:@db)
  end
end
