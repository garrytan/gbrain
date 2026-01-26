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

  test "slug uniqueness is enforced at database level" do
    existing = permaslugs(:published_post_permaslug)

    # Try to insert directly, bypassing validation
    assert_raises(ActiveRecord::RecordNotUnique) do
      Permaslug.connection.execute(
        "INSERT INTO permaslugs (post_id, slug, \"primary\", created_at, updated_at) VALUES (#{posts(:members_only_post).id}, '#{existing.slug}', false, NOW(), NOW())"
      )
    end
  end

  test "same slug cannot be used by different posts" do
    post1 = Post.create!(
      title: "Post One",
      slug: "unique-slug-test-#{SecureRandom.hex(4)}",
      status: "published",
      visibility: "public",
      author: users(:admin_user)
    )

    post2 = Post.create!(
      title: "Post Two",
      slug: "different-slug-#{SecureRandom.hex(4)}",
      status: "published",
      visibility: "public",
      author: users(:admin_user)
    )

    # Try to add post1's slug to post2
    duplicate = post2.permaslugs.build(slug: post1.slug, primary: false)
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:slug], "has already been taken"
  end
end
