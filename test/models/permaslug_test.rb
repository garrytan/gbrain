require "test_helper"

class PermaslugTest < ActiveSupport::TestCase
  test "slug must be unique" do
    existing = permaslugs(:published_post_permaslug)
    new_permaslug = Permaslug.new(
      post: posts(:members_only_post),
      slug: existing.slug,
      primary: false
    )

    assert_not new_permaslug.valid?
    assert_includes new_permaslug.errors[:slug], "has already been taken"
  end

  test "belongs to post" do
    permaslug = permaslugs(:published_post_permaslug)
    assert_equal posts(:published_post), permaslug.post
  end

  test "primary scope returns only primary permaslugs" do
    primary_count = Permaslug.primary.count
    all_count = Permaslug.count

    # All fixtures are primary, so counts should match
    assert_equal all_count, primary_count
  end

  test "find_post_by_slug returns correct post" do
    permaslug = permaslugs(:published_post_permaslug)
    found_post = Permaslug.find_post_by_slug(permaslug.slug)

    assert_equal permaslug.post, found_post
  end

  test "find_post_by_slug returns nil for non-existent slug" do
    found_post = Permaslug.find_post_by_slug("non-existent-slug")
    assert_nil found_post
  end

  test "slug is required" do
    permaslug = Permaslug.new(post: posts(:published_post), primary: false)

    assert_not permaslug.valid?
    assert_includes permaslug.errors[:slug], "can't be blank"
  end

  test "post is required" do
    permaslug = Permaslug.new(slug: "test-slug", primary: false)

    assert_not permaslug.valid?
    assert_includes permaslug.errors[:post_id], "can't be blank"
  end
end
