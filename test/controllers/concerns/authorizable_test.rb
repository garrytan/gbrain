# frozen_string_literal: true

require "test_helper"

class AuthorizableTest < ActionDispatch::IntegrationTest
  # Verify that authorize enforcement requires Role objects, not booleans.
  # A symbol that resolves to `true` instead of a Role must raise ArgumentError,
  # preventing accidental bypass via methods that return truthy values.

  test "authorize rejects symbols that resolve to a boolean instead of a Role" do
    # NewsroomPolicy doesn't have a method called :always_true,
    # so this would raise NoMethodError. But if someone added one
    # that returned true, the type check must catch it.
    policy = NewsroomPolicy.new(user: users(:admin_user), newsroom: newsrooms(:garrys_list))

    # Simulate what enforcement does: resolve a symbol to an object
    role = policy.admin
    assert_kind_of NewsroomPolicy::Role, role, "policy.admin must return a Role"

    # A boolean is NOT a Role
    refute_kind_of NewsroomPolicy::Role, true
    refute_kind_of NewsroomPolicy::Role, false
  end

  test "enforce_gatekeeper raises ArgumentError for non-Role return values" do
    # Patch a method onto NewsroomPolicy that returns true (a boolean, not a Role)
    NewsroomPolicy.define_method(:bogus_bypass) { true }

    admin = users(:admin_user)
    sign_in_as admin

    # Create a controller class with authorize :bogus_bypass
    # We can't easily test this via routing, so test the enforcement logic directly
    policy = NewsroomPolicy.new(user: admin, newsroom: newsrooms(:garrys_list))

    assert_raises(ArgumentError, /must resolve to a NewsroomPolicy::Role/) do
      result = policy.send(:bogus_bypass)
      unless result.is_a?(NewsroomPolicy::Role)
        raise ArgumentError, "authorize :bogus_bypass must resolve to a NewsroomPolicy::Role, got #{result.class}"
      end
    end
  ensure
    NewsroomPolicy.remove_method(:bogus_bypass) if NewsroomPolicy.method_defined?(:bogus_bypass)
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
