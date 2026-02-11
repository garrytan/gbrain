require "test_helper"

class FeatureFlagTest < ActiveSupport::TestCase
  test "enabled? returns false for unknown keys" do
    assert_equal false, FeatureFlag.enabled?(:nonexistent_flag)
  end

  test "enabled? returns false when flag exists but disabled" do
    flag = feature_flags(:require_payment)
    assert_equal false, flag.enabled
    assert_equal false, FeatureFlag.enabled?(:require_payment)
  end

  test "enabled? returns true when flag exists and enabled" do
    flag = feature_flags(:require_payment)
    flag.update!(enabled: true)
    assert_equal true, FeatureFlag.enabled?(:require_payment)
  end

  test "enabled? accepts string keys" do
    assert_equal false, FeatureFlag.enabled?("require_payment")
  end

  test "key must be present" do
    flag = FeatureFlag.new(key: nil, description: "Test")
    assert_not flag.valid?
    assert flag.errors[:key].any?
  end

  test "key must be unique" do
    FeatureFlag.create!(key: "unique_test", description: "First")
    duplicate = FeatureFlag.new(key: "unique_test", description: "Second")
    assert_not duplicate.valid?
    assert duplicate.errors[:key].any?
  end

  test "enabled defaults to false" do
    flag = FeatureFlag.create!(key: "new_flag", description: "Brand new")
    assert_equal false, flag.enabled
  end
end
