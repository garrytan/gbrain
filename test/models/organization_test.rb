require "test_helper"

class OrganizationTest < ActiveSupport::TestCase
  setup do
    @org = organizations(:growsf)
  end

  test "validates name presence" do
    org = Organization.new(slug: "test")
    assert_not org.valid?
    assert_includes org.errors[:name], "can't be blank"
  end

  test "validates slug uniqueness" do
    org = Organization.new(name: "Test", slug: @org.slug)
    assert_not org.valid?
    assert_includes org.errors[:slug], "has already been taken"
  end

  test "validates region inclusion" do
    org = Organization.new(name: "Test", slug: "test", region: "invalid")
    assert_not org.valid?
  end

  test "validates group_type inclusion" do
    org = Organization.new(name: "Test", slug: "test", group_type: "invalid")
    assert_not org.valid?
  end

  test "validates gl_affinity_score in range" do
    org = Organization.new(name: "Test", slug: "test", gl_affinity_score: 150)
    assert_not org.valid?
    assert_includes org.errors[:gl_affinity_score], "is not included in the list"

    org.gl_affinity_score = -150
    assert_not org.valid?

    org.gl_affinity_score = 50
    assert org.valid?
  end

  test "active scope excludes inactive organizations" do
    active_orgs = Organization.active
    assert_includes active_orgs, @org
    assert_not active_orgs.include?(organizations(:inactive_org))
  end

  test "allies scope returns positive affinity organizations" do
    ally_orgs = Organization.allies
    assert_includes ally_orgs, @org
    assert_not ally_orgs.include?(organizations(:opposition_org))
  end

  test "opposition scope returns negative affinity organizations" do
    opposition_orgs = Organization.opposition
    assert_not opposition_orgs.include?(@org)
    assert_includes opposition_orgs, organizations(:opposition_org)
  end

  test "in_region scope filters by region" do
    sf_orgs = Organization.in_region("sf")
    assert_includes sf_orgs, @org
    assert_not sf_orgs.include?(organizations(:ca_yimby))
  end

  test "with_issue scope filters by core issues" do
    housing_orgs = Organization.with_issue("housing")
    assert_includes housing_orgs, @org
  end

  test "generates slug from name if blank" do
    org = Organization.new(name: "Test Organization Name")
    org.save # Trigger before_save callback
    assert_equal "test-organization-name", org.slug
  end

  test "profile_text includes relevant fields" do
    text = @org.profile_text
    assert_includes text, @org.name
    assert_includes text, "housing"
  end

  test "to_recommendation_hash returns expected keys" do
    hash = @org.to_recommendation_hash
    assert hash.key?(:id)
    assert hash.key?(:name)
    assert hash.key?(:core_issues)
    assert hash.key?(:region)
    assert hash.key?(:gl_affinity_score)
  end

  test "ally? returns true for positive affinity" do
    assert @org.ally?
    assert_not organizations(:opposition_org).ally?
  end

  test "opposition? returns true for negative affinity" do
    assert_not @org.opposition?
    assert organizations(:opposition_org).opposition?
  end

  # ─── Garry's List lookup ──────────────────────────────────

  test "garrys_list returns the well-known org by slug" do
    gl = Organization.garrys_list
    assert_not_nil gl
    assert_equal "garrys-list", gl.slug
    assert_equal "Garry's List", gl.name
  end

  test "GARRYS_LIST_SLUG constant matches fixture" do
    assert_equal "garrys-list", Organization::GARRYS_LIST_SLUG
  end

  test "affinity_classification returns correct classification" do
    @org.gl_affinity_score = 100
    assert_equal :strong_ally, @org.affinity_classification

    @org.gl_affinity_score = 60
    assert_equal :aligned, @org.affinity_classification

    @org.gl_affinity_score = 30
    assert_equal :weak_ally, @org.affinity_classification

    @org.gl_affinity_score = 10
    assert_equal :neutral, @org.affinity_classification

    @org.gl_affinity_score = -30
    assert_equal :opposed, @org.affinity_classification

    @org.gl_affinity_score = -80
    assert_equal :strong_opposition, @org.affinity_classification
  end
end
