# frozen_string_literal: true

# Sets a default outlet for all tests (GL) and provides
# a block helper to swap outlets for RA-specific assertions.
module OutletTestHelper
  # Order matters here. Three forces converge in `before_setup`:
  #
  #   1. ActiveSupport::Testing::SetupAndTeardown is *prepended* into
  #      ActiveSupport::TestCase. Its `before_setup` does `super; run_callbacks :setup`,
  #      meaning every `setup do … end` block fires AFTER its super returns.
  #   2. ActiveSupport::CurrentAttributes::TestHelper is *included* via the
  #      Railtie. Its `before_setup` does `clear_all; super`, wiping every
  #      Current.* attribute on its way down the chain.
  #   3. OutletTestHelper is *included* later (in test_helper.rb), so it sits
  #      ABOVE CurrentAttributes::TestHelper in the ancestor chain.
  #
  # If we set Current before super, CurrentAttributes::TestHelper.clear_all
  # immediately blanks it back to nil. Calling super first lets the clear run,
  # then we set Current, and SetupAndTeardown's run_callbacks :setup fires the
  # `setup do` blocks with Current populated.
  def before_setup
    super
    Current.outlet = Outlets::GarrysList
    Current.newsroom = Newsroom.find_by(slug: "garrys-list")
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
