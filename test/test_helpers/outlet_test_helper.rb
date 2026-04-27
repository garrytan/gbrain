# frozen_string_literal: true

# Sets a default outlet for all tests (GL) and provides
# a block helper to swap outlets for RA-specific assertions.
module OutletTestHelper
  # Use before_setup, not setup. In Rails 8, `setup do ... end` blocks register
  # :before callbacks on the :setup chain, and ActiveSupport fires that chain
  # from `before_setup` (BEFORE `def setup` runs). So if we set Current.newsroom
  # in `def setup`, the `setup do` blocks already ran with Current = nil.
  # Setting it in before_setup before super means it's live for every callback.
  def before_setup
    Current.outlet = Outlets::GarrysList
    Current.newsroom = Newsroom.find_by(slug: "garrys-list")
    super
  end

  def with_outlet(outlet)
    old = Current.outlet
    Current.outlet = outlet
    yield
  ensure
    Current.outlet = old
  end
end

# Base test class for outlet-scoped test suites.
# Subclass and set `self.outlet` to bind a suite to an outlet.
#
#   class GarrysListInterfaceTest < Outlets::TestCase
#     self.outlet = Outlets::GarrysList
#
#     test "has posts feature" do
#       assert outlet.feature?(:posts)
#     end
#   end
#
# The outlet is the state. Every test in the suite runs against it.
class Outlets::TestCase < ActiveSupport::TestCase
  class << self
    attr_accessor :outlet
  end

  def outlet = self.class.outlet

  setup do
    skip "Abstract base — subclass with self.outlet = ..." unless outlet
    Current.outlet = outlet
  end
end

# Integration test variant — same pattern, but inherits from IntegrationTest
# so you can make requests.
class Outlets::IntegrationTestCase < ActionDispatch::IntegrationTest
  class << self
    attr_accessor :outlet
  end

  def outlet = self.class.outlet

  setup do
    skip "Abstract base — subclass with self.outlet = ..." unless outlet
    Current.outlet = outlet
  end
end
