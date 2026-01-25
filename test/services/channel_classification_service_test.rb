require "test_helper"

class ChannelClassificationServiceTest < ActiveSupport::TestCase
  setup do
    @service = ChannelClassificationService.new(verbose: false)
    @housing = channels(:housing)
    @public_safety = channels(:public_safety)
    @uncategorized = channels(:uncategorized)
  end

  test "classify_bundle returns nil for nil bundle" do
    assert_nil @service.classify_bundle(nil)
  end

  test "classify_bundle returns nil for bundle without root_content_source" do
    bundle = ContentBundle.new
    assert_nil @service.classify_bundle(bundle)
  end

  test "classify_bundle skips already classified sources" do
    source = content_sources(:garry_tweet)
    source.update!(classified_at: Time.current)

    bundle = ContentBundle.new(root_content_source: source)
    assert_nil @service.classify_bundle(bundle)
  end

  test "classify_bundle uses keyword matching first" do
    # Create a source with keyword-matchable content
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/keyword123",
      source_type: :tweet,
      raw_content: "We need more housing and YIMBY policies in SF!",
      metadata: { author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      feed_eligible: true
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      role: :root,
      position: 0
    )

    result = @service.classify_bundle(bundle)

    assert_not_nil result
    assert_equal "keyword", result[:method]
    assert_includes result[:channels], @housing
    assert source.reload.classified_at.present?
  end

  test "classify_bundle marks source as classified" do
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/mark123",
      source_type: :tweet,
      raw_content: "YIMBY forever!",
      metadata: { author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      feed_eligible: true
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      role: :root,
      position: 0
    )

    @service.classify_bundle(bundle)

    assert source.reload.classified_at.present?
  end

  test "classify_bundle creates content_classifications" do
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/class123",
      source_type: :tweet,
      raw_content: "Police need more resources for public safety",
      metadata: { author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      feed_eligible: true
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      role: :root,
      position: 0
    )

    @service.classify_bundle(bundle)

    assert source.content_classifications.any?
    assert_includes source.channels, @public_safety
  end

  test "kill_file_name returns classifier" do
    assert_equal "classifier", @service.kill_file_name
  end

  # Test Channel.match_by_keywords integration
  test "keyword matching finds multiple channels" do
    text = "The housing crisis and police response are linked"
    matches = Channel.match_by_keywords(text)

    assert_includes matches, @housing
    assert_includes matches, @public_safety
  end

  test "keyword matching is case insensitive" do
    text = "YIMBY activists support HOUSING development"
    matches = Channel.match_by_keywords(text)

    assert_includes matches, @housing
  end

  test "uncategorized channel has no keywords" do
    assert_empty @uncategorized.keywords
  end
end
