require "test_helper"

class XAccountTest < ActiveSupport::TestCase
  setup do
    @garry = x_accounts(:garrytan)
    @growsf = x_accounts(:growsf)
    @opposition = x_accounts(:opposition_account)
    @inactive = x_accounts(:inactive_account)
  end

  # Validations
  test "validates username presence" do
    account = XAccount.new(username: nil)
    assert_not account.valid?
    assert_includes account.errors[:username], "can't be blank"
  end

  test "validates username uniqueness" do
    account = XAccount.new(username: @garry.username)
    assert_not account.valid?
    assert_includes account.errors[:username], "has already been taken"
  end

  test "valid with required attributes" do
    account = XAccount.new(username: "newuser")
    assert account.valid?
  end

  # Scopes
  test "active scope returns only active accounts" do
    active = XAccount.active
    assert_includes active, @garry
    assert_includes active, @growsf
    assert_not_includes active, @inactive
  end

  test "garry scope returns only garry accounts" do
    garry_accounts = XAccount.garry
    assert_includes garry_accounts, @garry
    assert_not_includes garry_accounts, @growsf
    assert_equal 1, garry_accounts.count
  end

  # Class methods
  test "garry_account returns the garry account" do
    assert_equal @garry, XAccount.garry_account
  end

  # Instance methods
  test "affinity_score returns 100 for garry account" do
    assert_equal 100, @garry.affinity_score
  end

  test "affinity_score returns organization score when linked" do
    assert_equal 100, @growsf.affinity_score  # growsf org has score 100
    assert_equal -80, @opposition.affinity_score  # opposition_org has score -80
  end

  test "affinity_score returns 0 when no organization" do
    @inactive.organization = nil
    assert_equal 0, @inactive.affinity_score
  end

  test "to_s returns @username format" do
    assert_equal "@garrytan", @garry.to_s
    assert_equal "@growsf", @growsf.to_s
  end

  # Associations
  test "belongs to organization optionally" do
    assert_nil @garry.organization
    assert_equal organizations(:growsf), @growsf.organization
  end

  test "has many tweet_links" do
    assert_respond_to @garry, :tweet_links
  end
end
