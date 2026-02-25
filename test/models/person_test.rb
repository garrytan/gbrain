require "test_helper"

class PersonTest < ActiveSupport::TestCase
  # ─── Validations ────────────────────────────────────────────

  test "requires name — cannot save without it" do
    # generate_slug calls name.parameterize, so nil name raises
    person = Person.new(name: nil, slug: "manual-slug")
    refute person.valid?
    assert_includes person.errors[:name], "can't be blank"
  end

  test "auto-generates slug so slug validation always passes for new records" do
    person = Person.new(name: "Test Person")
    # generate_slug callback fills slug before validation
    assert person.valid?
    assert_equal "test-person", person.slug
  end

  test "slug must be unique" do
    Person.create!(name: "Unique Person", slug: "unique-person")
    duplicate = Person.new(name: "Another Person", slug: "unique-person")
    refute duplicate.valid?
    assert_includes duplicate.errors[:slug], "has already been taken"
  end

  # ─── generate_slug ──────────────────────────────────────────

  test "generates slug from name on create" do
    person = Person.create!(name: "Jane Doe")
    assert_equal "jane-doe", person.slug
  end

  test "slug collision detection appends counter" do
    Person.create!(name: "John Smith")
    second = Person.create!(name: "John Smith Duplicate", slug: nil)
    # Since name is different, slug will differ
    assert second.slug.present?

    # Create a true collision by making slug match
    third = Person.new(name: "John Smith")
    third.save!
    assert_equal "john-smith-1", third.slug
  end

  test "does not overwrite existing slug" do
    person = Person.create!(name: "Has Slug", slug: "custom-slug")
    assert_equal "custom-slug", person.slug
  end

  # ─── to_s ───────────────────────────────────────────────────

  test "to_s returns name" do
    person = people(:daniel_lurie)
    assert_equal "Daniel Lurie", person.to_s
  end

  # ─── current_office ─────────────────────────────────────────

  test "current_office returns active incumbency" do
    person = people(:daniel_lurie)
    office = person.current_office
    assert_not_nil office
    assert_equal "active", office.status
  end

  test "current_office returns nil when no active incumbency" do
    person = people(:mark_farrell)
    assert_nil person.current_office
  end

  # ─── endorsed_candidacies ───────────────────────────────────

  test "endorsed_candidacies returns only endorsed" do
    person = people(:daniel_lurie)
    endorsed = person.endorsed_candidacies
    assert endorsed.any?
    endorsed.each do |c|
      assert c.gl_endorsement_endorsed?
    end
  end

  test "endorsed_candidacies excludes non-endorsed" do
    person = people(:mark_farrell)
    assert_empty person.endorsed_candidacies
  end

  # ─── with_endorsements scope ────────────────────────────────

  test "with_endorsements scope returns people who have any endorsement" do
    people_with = Person.with_endorsements
    assert_includes people_with, people(:daniel_lurie)
  end
end
