require "test_helper"

class ContentBundleItemTest < ActiveSupport::TestCase
  test "role enum includes all expected types" do
    assert ContentBundleItem.roles.key?("root")
    assert ContentBundleItem.roles.key?("quoted")
    assert ContentBundleItem.roles.key?("thread_item")
    assert ContentBundleItem.roles.key?("linked_article")
  end

  test "validates presence of position" do
    source = content_sources(:garry_tweet)
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single
    )

    item = ContentBundleItem.new(
      content_bundle: bundle,
      content_source: source,
      role: :root
    )

    assert_not item.valid?
    assert_includes item.errors[:position], "can't be blank"
  end

  test "validates uniqueness of content_source within bundle" do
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

    duplicate = ContentBundleItem.new(
      content_bundle: bundle,
      content_source: source,
      position: 1,
      role: :thread_item
    )

    assert_not duplicate.valid?
    assert_includes duplicate.errors[:content_source_id], "has already been taken"
  end

  test "default scope orders by position" do
    source1 = content_sources(:garry_tweet)
    source2 = content_sources(:growsf_article)
    bundle = ContentBundle.create!(
      root_content_source: source1,
      bundle_type: :single
    )

    # Create in reverse order
    item2 = ContentBundleItem.create!(content_bundle: bundle, content_source: source2, position: 1, role: :linked_article)
    item1 = ContentBundleItem.create!(content_bundle: bundle, content_source: source1, position: 0, role: :root)

    items = bundle.content_bundle_items.to_a
    assert_equal item1, items.first
    assert_equal item2, items.second
  end
end
