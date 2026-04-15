require "test_helper"

class OfficeTest < ActiveSupport::TestCase
  # ── Slug Generation ──

  test "generates slug from OCD ID and title" do
    office = Office.new(
      jurisdiction: jurisdictions(:san_francisco),
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco",
      title: "City Attorney",
      level: "municipal"
    )
    office.valid?
    assert_equal "san-francisco-city-attorney", office.slug
  end

  test "does not overwrite existing slug" do
    office = Office.new(
      jurisdiction: jurisdictions(:san_francisco),
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco",
      title: "Something",
      level: "municipal",
      slug: "custom-slug"
    )
    office.valid?
    assert_equal "custom-slug", office.slug
  end

  test "handles slug collisions with counter" do
    # san-francisco-mayor already exists from fixtures (now with OCD ID)
    office = Office.new(
      jurisdiction: jurisdictions(:san_francisco),
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco",
      title: "Mayor",
      level: "municipal"
    )
    office.valid?
    assert_equal "san-francisco-mayor-1", office.slug
  end

  # ── to_param ──

  test "to_param returns slug" do
    assert_equal "san-francisco-mayor", offices(:sf_mayor).to_param
  end

  # ── full_title ──

  test "full_title combines jurisdiction name and title" do
    assert_equal "San Francisco Mayor", offices(:sf_mayor).full_title
    assert_equal "California Governor", offices(:ca_governor).full_title
  end

  # ── next_race ──

  test "next_race returns race for upcoming election" do
    office = offices(:sf_mayor)
    race = office.next_race
    assert_not_nil race
    assert_equal races(:sf_mayor_2026), race
  end

  test "next_race returns nil when no upcoming election" do
    Election.where("date >= ?", Date.current).update_all(date: 1.year.ago)
    office = offices(:sf_mayor)
    assert_nil office.next_race
  end

  test "next_race accepts explicit election" do
    office = offices(:sf_mayor)
    race = office.next_race(elections(:november_2024))
    assert_equal races(:sf_mayor_2024), race
  end

  # ── current_incumbents ──

  test "current_incumbents returns active incumbents" do
    office = offices(:sf_mayor)
    incumbents = office.current_incumbents
    assert_equal 1, incumbents.size
    assert_equal "Daniel Lurie", incumbents.first.person.name
  end

  test "current_incumbents returns multiple for districted office" do
    office = offices(:sf_board_of_supervisors)
    incumbents = office.current_incumbents
    assert_equal 2, incumbents.size
    names = incumbents.map { |i| i.person.name }.sort
    assert_includes names, "Matt Dorsey"
    assert_includes names, "Rafael Mandelman"
  end

  # ── Validations ──

  test "requires title" do
    office = Office.new(jurisdiction: jurisdictions(:san_francisco), level: "municipal")
    assert_not office.valid?
    assert_includes office.errors[:title], "can't be blank"
  end

  test "validates level inclusion" do
    office = offices(:sf_mayor)
    office.level = "galactic"
    assert_not office.valid?
    assert_includes office.errors[:level], "is not included in the list"
  end

  test "validates voting_method inclusion" do
    office = offices(:sf_mayor)
    office.voting_method = "rock_paper_scissors"
    assert_not office.valid?
    assert_includes office.errors[:voting_method], "is not included in the list"
  end
end
