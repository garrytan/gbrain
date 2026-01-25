require "test_helper"

class ChannelTest < ActiveSupport::TestCase
  setup do
    @housing = channels(:housing)
    @public_safety = channels(:public_safety)
    @uncategorized = channels(:uncategorized)
    @inactive = channels(:inactive_channel)
    @sf_mayor = channels(:sf_mayor_2024)
    @prop_m = channels(:sf_prop_m_2024)
  end

  # Validations
  test "validates channel_type presence" do
    channel = Channel.new(name: "test", display_name: "Test")
    assert_not channel.valid?
    assert_includes channel.errors[:channel_type], "can't be blank"
  end

  test "validates channel_type inclusion" do
    channel = Channel.new(name: "test", display_name: "Test", channel_type: "invalid")
    assert_not channel.valid?
    assert_includes channel.errors[:channel_type], "is not included in the list"
  end

  test "validates name presence" do
    channel = Channel.new(channel_type: "issue", display_name: "Test")
    assert_not channel.valid?
    assert_includes channel.errors[:name], "can't be blank"
  end

  test "validates name uniqueness" do
    channel = Channel.new(channel_type: "issue", name: "housing", display_name: "Duplicate Housing")
    assert_not channel.valid?
    assert_includes channel.errors[:name], "has already been taken"
  end

  test "validates display_name presence" do
    channel = Channel.new(channel_type: "issue", name: "test")
    assert_not channel.valid?
    assert_includes channel.errors[:display_name], "can't be blank"
  end

  # Channel types
  test "CHANNEL_TYPES includes all types" do
    assert_includes Channel::CHANNEL_TYPES, "issue"
    assert_includes Channel::CHANNEL_TYPES, "race"
    assert_includes Channel::CHANNEL_TYPES, "proposition"
    assert_includes Channel::CHANNEL_TYPES, "politician"
  end

  # Scopes
  test "active scope returns only active channels" do
    active = Channel.active
    assert_includes active, @housing
    assert_includes active, @public_safety
    assert_not_includes active, @inactive
  end

  test "ordered scope orders by position then display_name" do
    channels = Channel.active.ordered
    positions = channels.map(&:position)
    assert_equal positions, positions.sort
  end

  test "issues scope returns only issue channels" do
    issues = Channel.issues
    assert_includes issues, @housing
    assert_includes issues, @public_safety
    assert_not_includes issues, @sf_mayor
    assert_not_includes issues, @prop_m
  end

  test "races scope returns only race channels" do
    races = Channel.races
    assert_includes races, @sf_mayor
    assert_not_includes races, @housing
  end

  test "propositions scope returns only proposition channels" do
    props = Channel.propositions
    assert_includes props, @prop_m
    assert_not_includes props, @housing
  end

  # Keyword matching
  test "match_by_keywords finds channels by keyword" do
    text = "The new housing policy is very YIMBY"
    matches = Channel.match_by_keywords(text)
    assert_includes matches, @housing
    assert_not_includes matches, @public_safety
  end

  test "match_by_keywords is case insensitive" do
    text = "HOUSING development in SF"
    matches = Channel.match_by_keywords(text)
    assert_includes matches, @housing
  end

  test "match_by_keywords returns empty for blank text" do
    assert_empty Channel.match_by_keywords(nil)
    assert_empty Channel.match_by_keywords("")
  end

  test "match_by_keywords only searches active channels" do
    text = "Something inactive here"
    matches = Channel.match_by_keywords(text)
    assert_not_includes matches, @inactive
  end

  test "match_by_keywords can match multiple channels" do
    text = "The police need more housing units"
    matches = Channel.match_by_keywords(text)
    assert_includes matches, @housing
    assert_includes matches, @public_safety
  end

  # Type predicates
  test "issue? returns true for issue channels" do
    assert @housing.issue?
    assert_not @sf_mayor.issue?
  end

  test "race? returns true for race channels" do
    assert @sf_mayor.race?
    assert_not @housing.race?
  end

  test "proposition? returns true for proposition channels" do
    assert @prop_m.proposition?
    assert_not @housing.proposition?
  end

  test "politician? returns false for non-politician channels" do
    assert_not @housing.politician?
    assert_not @sf_mayor.politician?
  end

  # Associations
  test "has many content_classifications" do
    assert_respond_to @housing, :content_classifications
  end

  test "has many content_sources through content_classifications" do
    assert_respond_to @housing, :content_sources
    assert @housing.content_sources.count >= 1
  end

  # Metadata
  test "race channels have election metadata" do
    assert_equal "2024-11-05", @sf_mayor.metadata["election_date"]
    assert_equal "mayor", @sf_mayor.metadata["office"]
    assert_equal "sf", @sf_mayor.metadata["jurisdiction"]
  end

  test "proposition channels have election metadata" do
    assert_equal "2024-11-05", @prop_m.metadata["election_date"]
    assert_equal "sf", @prop_m.metadata["jurisdiction"]
    assert_equal "M", @prop_m.metadata["number"]
  end
end
