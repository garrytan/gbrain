require "test_helper"

class AppConstantsTest < ActiveSupport::TestCase
  test "email_domain returns non-empty string for all categories" do
    %i[transactional marketing events notifications].each do |category|
      domain = AppConstants.email_domain(category)
      assert domain.present?, "email_domain(:#{category}) should not be blank"
      assert_kind_of String, domain
    end
  end

  test "email_domains returns all four categories" do
    domains = AppConstants.email_domains
    assert_equal 4, domains.size
    assert domains.key?(:transactional)
    assert domains.key?(:marketing)
    assert domains.key?(:events)
    assert domains.key?(:notifications)
  end
end
