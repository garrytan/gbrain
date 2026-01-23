require "test_helper"

class PoliticalGroupTest < ActiveSupport::TestCase
  setup do
    @group = political_groups(:growsf)
  end

  test "validates name presence" do
    group = PoliticalGroup.new(slug: "test")
    assert_not group.valid?
    assert_includes group.errors[:name], "can't be blank"
  end

  test "validates slug uniqueness" do
    group = PoliticalGroup.new(name: "Test", slug: @group.slug)
    assert_not group.valid?
    assert_includes group.errors[:slug], "has already been taken"
  end

  test "validates region inclusion" do
    group = PoliticalGroup.new(name: "Test", slug: "test", region: "invalid")
    assert_not group.valid?
  end

  test "validates group_type inclusion" do
    group = PoliticalGroup.new(name: "Test", slug: "test", group_type: "invalid")
    assert_not group.valid?
  end

  test "active scope excludes inactive groups" do
    active_groups = PoliticalGroup.active
    assert_includes active_groups, @group
    assert_not active_groups.include?(political_groups(:inactive_group))
  end

  test "in_region scope filters by region" do
    sf_groups = PoliticalGroup.in_region("sf")
    assert_includes sf_groups, @group
    assert_not sf_groups.include?(political_groups(:ca_yimby))
  end

  test "with_issue scope filters by core issues" do
    housing_groups = PoliticalGroup.with_issue("housing")
    assert_includes housing_groups, @group
  end

  test "generates slug from name if blank" do
    group = PoliticalGroup.new(name: "Test Group Name")
    group.save # Trigger before_save callback
    assert_equal "test-group-name", group.slug
  end

  test "profile_text includes relevant fields" do
    text = @group.profile_text
    assert_includes text, @group.name
    assert_includes text, "housing"
  end

  test "to_recommendation_hash returns expected keys" do
    hash = @group.to_recommendation_hash
    assert hash.key?(:id)
    assert hash.key?(:name)
    assert hash.key?(:core_issues)
    assert hash.key?(:region)
  end
end
