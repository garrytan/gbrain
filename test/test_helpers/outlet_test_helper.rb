# frozen_string_literal: true

# Sets a default outlet for all tests (GL) and provides
# a block helper to swap outlets for RA-specific assertions.
module OutletTestHelper
  def setup
    # Set Current BEFORE super so any `setup do ... end` callbacks the test
    # class registers can rely on Current.newsroom (e.g. ContentSource.create!
    # auto-defaulting to GL via before_validation :default_newsroom_from_current).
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
