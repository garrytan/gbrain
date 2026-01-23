require "test_helper"

class ContentBundleTest < ActiveSupport::TestCase
  test "bundle_type enum includes all expected types" do
    assert ContentBundle.bundle_types.key?("single")
    assert ContentBundle.bundle_types.key?("thread")
    assert ContentBundle.bundle_types.key?("quote_thread")
  end

  test "validates presence of bundle_type" do
    bundle = ContentBundle.new(root_content_source: content_sources(:garry_tweet))
    assert_not bundle.valid?
    assert_includes bundle.errors[:bundle_type], "can't be blank"
  end

  test "has_context? returns true for thread bundles" do
    bundle = ContentBundle.new(bundle_type: :thread)
    assert bundle.has_context?
  end

  test "has_context? returns true for quote_thread bundles" do
    bundle = ContentBundle.new(bundle_type: :quote_thread)
    assert bundle.has_context?
  end

  test "has_context? returns false for single bundles with one item" do
    source = content_sources(:garry_tweet)
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      position: 0,
      role: :root
    )

    assert_not bundle.has_context?
  end

  test "has_context? returns true for single bundles with multiple items" do
    source1 = content_sources(:garry_tweet)
    source2 = content_sources(:growsf_article)
    bundle = ContentBundle.create!(
      root_content_source: source1,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: source1, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source2, position: 1, role: :linked_article)

    assert bundle.has_context?
  end
end
