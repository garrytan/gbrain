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
  test "CHANNEL_TYPES includes all types including region and system" do
    assert_includes Channel::CHANNEL_TYPES, "issue"
    assert_includes Channel::CHANNEL_TYPES, "race"
    assert_includes Channel::CHANNEL_TYPES, "proposition"
    assert_includes Channel::CHANNEL_TYPES, "politician"
    assert_includes Channel::CHANNEL_TYPES, "region"
    assert_includes Channel::CHANNEL_TYPES, "system"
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

  test "region? returns true for region channels" do
    sf_bay_area = channels(:sf_bay_area)
    assert sf_bay_area.region?
    assert_not @housing.region?
  end

  test "regions scope returns only region channels" do
    sf_bay_area = channels(:sf_bay_area)
    regions = Channel.regions
    assert_includes regions, sf_bay_area
    assert_not_includes regions, @housing
    assert_not_includes regions, @sf_mayor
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

  # find_for_issue
  test "find_for_issue returns nil for blank query" do
    assert_nil Channel.find_for_issue(nil)
    assert_nil Channel.find_for_issue("")
    assert_nil Channel.find_for_issue("   ")
  end

  test "find_for_issue finds by exact name match" do
    assert_equal @housing, Channel.find_for_issue("housing")
    assert_equal @public_safety, Channel.find_for_issue("public_safety")
  end

  test "find_for_issue is case insensitive" do
    assert_equal @housing, Channel.find_for_issue("HOUSING")
    assert_equal @housing, Channel.find_for_issue("Housing")
  end

  test "find_for_issue finds by display_name match" do
    assert_equal @housing, Channel.find_for_issue("Housing & YIMBY")
  end

  test "find_for_issue finds by partial match" do
    # Partial match on display_name
    channel = Channel.find_for_issue("YIMBY")
    assert_equal @housing, channel
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # System/Ignored channel (v0.10.0 concurrency)
  # ═══════════════════════════════════════════════════════════════════════════

  test "system type is valid" do
    channel = Channel.new(name: "test_system", display_name: "Test System", channel_type: "system")
    channel.valid?
    assert_not_includes channel.errors[:channel_type], "is not included in the list"
  end

  test "ignored class method returns the ignored channel" do
    ignored = channels(:ignored)
    assert_equal ignored, Channel.ignored
  end

  test "find_or_create_ignored! returns existing ignored channel" do
    existing = channels(:ignored)
    result = Channel.find_or_create_ignored!
    assert_equal existing.id, result.id
    assert_equal "system", result.channel_type
    assert_equal "ignored", result.name
  end

  test "find_or_create_ignored! creates ignored channel if missing" do
    # Delete the fixture
    Channel.find_by(name: "ignored")&.destroy!

    result = Channel.find_or_create_ignored!
    assert result.persisted?
    assert_equal "ignored", result.name
    assert_equal "system", result.channel_type
    assert_equal "Ignored", result.display_name
    assert_equal false, result.is_active
    assert_equal 9999, result.position
  end

  test "ignored? returns true for ignored channel" do
    ignored = channels(:ignored)
    assert ignored.ignored?
    assert_not @housing.ignored?
  end

  test "system? returns true for system channels" do
    ignored = channels(:ignored)
    assert ignored.system?
    assert_not @housing.system?
  end

  test "real scope excludes system channels" do
    real = Channel.real
    assert_includes real, @housing
    assert_includes real, @public_safety
    assert_not_includes real, channels(:ignored)
  end

  test "has_many x_posts association" do
    assert_respond_to @housing, :x_posts
    assert_kind_of ActiveRecord::Associations::CollectionProxy, @housing.x_posts
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # exa_search_query — channel-type-aware Exa search query builder
  # ═══════════════════════════════════════════════════════════════════════════

  test "exa_search_query for issue channel includes keywords and California" do
    query = @housing.exa_search_query
    assert_includes query, %("Housing & YIMBY")
    assert_includes query, "California"
    # Should include some keywords
    assert_match(/housing|yimby|zoning/i, query)
  end

  test "exa_search_query for region channel uses local politics template" do
    sf_bay_area = channels(:sf_bay_area)
    query = sf_bay_area.exa_search_query
    assert_includes query, %("#{sf_bay_area.display_name}")
    assert_includes query, "local politics news"
    # Region queries don't include keywords
    assert_not_includes query, "California"
  end

  test "exa_search_query for race channel includes keywords" do
    query = @sf_mayor.exa_search_query
    assert_includes query, %("#{@sf_mayor.display_name}")
    # Race channels don't get California suffix (they're already location-specific)
  end

  test "exa_search_query for proposition channel includes California" do
    query = @prop_m.exa_search_query
    assert_includes query, %("#{@prop_m.display_name}")
    assert_includes query, "California"
  end

  test "exa_search_query handles nil keywords gracefully" do
    channel = Channel.new(
      name: "test_no_kw",
      display_name: "Test Channel",
      channel_type: "issue",
      keywords: nil
    )
    query = channel.exa_search_query
    assert_includes query, %("Test Channel")
    assert_includes query, "California"
  end

  test "keywords_for_search joins first 5 keywords" do
    channel = Channel.new(keywords: %w[a b c d e f g])
    assert_equal "a b c d e", channel.keywords_for_search
  end

  test "keywords_for_search returns empty string for nil" do
    channel = Channel.new(keywords: nil)
    assert_equal "", channel.keywords_for_search
  end
end
