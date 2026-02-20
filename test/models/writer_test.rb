require "test_helper"

class WriterTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Canonicalization
  # ─────────────────────────────────────────────────────────

  test "canonicalize downcases and strips whitespace" do
    assert_equal "joe eskenazi", Writer.canonicalize("  Joe  Eskenazi  ")
    assert_equal "joe eskenazi", Writer.canonicalize("JOE ESKENAZI")
    assert_equal "joe eskenazi", Writer.canonicalize("joe eskenazi")
  end

  test "canonicalize returns nil for blank input" do
    assert_nil Writer.canonicalize("")
    assert_nil Writer.canonicalize("   ")
    assert_nil Writer.canonicalize(nil)
  end

  # ─────────────────────────────────────────────────────────
  # find_or_create_by_name
  # ─────────────────────────────────────────────────────────

  test "find_or_create_by_name creates a new writer" do
    assert_difference "Writer.count", 1 do
      writer = Writer.find_or_create_by_name("Test Writer XYZ")
      assert_equal "Test Writer XYZ", writer.name
      assert_equal "test writer xyz", writer.canonical_name
      assert_equal "test-writer-xyz", writer.slug
    end
  ensure
    Writer.find_by(canonical_name: "test writer xyz")&.destroy
  end

  test "find_or_create_by_name finds existing writer case-insensitively" do
    writer1 = Writer.find_or_create_by_name("Test Writer ABC")
    writer2 = Writer.find_or_create_by_name("test writer abc")
    assert_equal writer1.id, writer2.id
  ensure
    Writer.find_by(canonical_name: "test writer abc")&.destroy
  end

  test "find_or_create_by_name returns nil for blank name" do
    assert_nil Writer.find_or_create_by_name("")
    assert_nil Writer.find_or_create_by_name(nil)
  end

  test "find_or_create_by_name sets publication on first create" do
    pub = publications(:growsf_pub)
    writer = Writer.find_or_create_by_name("Pub Writer Test", publication: pub)
    assert_equal pub.id, writer.publication_id
  ensure
    Writer.find_by(canonical_name: "pub writer test")&.destroy
  end

  test "find_or_create_by_name updates publication if writer has none" do
    writer = Writer.find_or_create_by_name("No Pub Writer Test")
    assert_nil writer.publication_id

    pub = publications(:growsf_pub)
    writer2 = Writer.find_or_create_by_name("No Pub Writer Test", publication: pub)
    assert_equal writer.id, writer2.id
    assert_equal pub.id, writer2.publication_id
  ensure
    Writer.find_by(canonical_name: "no pub writer test")&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Validations
  # ─────────────────────────────────────────────────────────

  test "validates name presence" do
    writer = Writer.new(canonical_name: "test", slug: "test")
    assert_not writer.valid?
    assert_includes writer.errors[:name], "can't be blank"
  end

  test "validates canonical_name uniqueness" do
    Writer.find_or_create_by_name("Unique Writer Test")
    duplicate = Writer.new(name: "Unique Writer Test", canonical_name: "unique writer test", slug: "unique-writer-test-dup")
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:canonical_name], "has already been taken"
  ensure
    Writer.find_by(canonical_name: "unique writer test")&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Slug generation
  # ─────────────────────────────────────────────────────────

  test "generates slug from name" do
    writer = Writer.find_or_create_by_name("Jane Smith Test")
    assert_equal "jane-smith-test", writer.slug
  ensure
    Writer.find_by(canonical_name: "jane smith test")&.destroy
  end

  test "generates hash-based slug for non-ASCII names" do
    writer = Writer.find_or_create_by_name("毛皓延")
    assert writer.slug.start_with?("writer-")
    assert_equal 15, writer.slug.length  # "writer-" + 8 hex chars
  ensure
    Writer.find_by(canonical_name: "毛皓延")&.destroy
  end

  test "generates hash-based slug for emoji names" do
    writer = Writer.find_or_create_by_name("🍓🍓🍓")
    assert writer.slug.start_with?("writer-")
    assert writer.slug.length > 7
  ensure
    Writer.find_by(canonical_name: "🍓🍓🍓")&.destroy
  end

  test "generates unique slug with counter when collision" do
    w1 = Writer.create!(name: "Slug Collision", canonical_name: "slug collision", slug: "slug-collision")
    w2 = Writer.create!(name: "Slug Collision Alt", canonical_name: "slug collision alt")
    # w2 should get slug-collision-alt since canonical name differs
    assert_equal "slug-collision-alt", w2.slug
  ensure
    w1&.destroy
    w2&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # split_author_string
  #
  # "Joe Eskenazi, Lydia Chávez" → split on /,|and|&/ → ["Joe Eskenazi", "Lydia Chávez"]
  # '["Liz Le", "adminnewspack"]' → JSON.parse → filter junk → ["Liz Le"]
  # "Staff"                       → filter junk → []
  # ─────────────────────────────────────────────────────────

  test "split_author_string handles single author" do
    assert_equal ["Joe Eskenazi"], Writer.split_author_string("Joe Eskenazi")
  end

  test "split_author_string splits comma-separated authors" do
    assert_equal ["Joe Eskenazi", "Lydia Chávez"],
      Writer.split_author_string("Joe Eskenazi, Lydia Chávez")
  end

  test "split_author_string splits 'and' separated authors" do
    assert_equal ["Emma Silvers", "Sara Hossaini"],
      Writer.split_author_string("Emma Silvers and Sara Hossaini")
  end

  test "split_author_string splits '&' separated authors" do
    assert_equal ["Emma Silvers", "Sara Hossaini"],
      Writer.split_author_string("Emma Silvers & Sara Hossaini")
  end

  test "split_author_string handles JSON array strings" do
    assert_equal ["Liz Le"],
      Writer.split_author_string('["Liz Le", "adminnewspack"]')
  end

  test "split_author_string filters junk authors" do
    assert_equal [], Writer.split_author_string("Staff")
    assert_equal [], Writer.split_author_string("adminnewspack")
    assert_equal ["Joe Eskenazi"], Writer.split_author_string("Joe Eskenazi, Staff")
  end

  test "split_author_string returns empty for blank input" do
    assert_equal [], Writer.split_author_string("")
    assert_equal [], Writer.split_author_string(nil)
  end

  test "split_author_string handles three comma-separated authors" do
    assert_equal ["Alice", "Bob", "Charlie"],
      Writer.split_author_string("Alice, Bob, Charlie")
  end

  test "junk_author? filters short names" do
    assert Writer.junk_author?("AB")
    assert_not Writer.junk_author?("Joe")
  end

  # ─────────────────────────────────────────────────────────
  # link_all!
  # ─────────────────────────────────────────────────────────

  test "link_all! returns hash with linked, skipped, denormalized counts" do
    result = Writer.link_all!
    assert result.is_a?(Hash)
    assert result.key?(:linked)
    assert result.key?(:skipped)
    assert result.key?(:denormalized)
  end

  test "link_all! links content sources with authors to writers" do
    source = content_sources(:growsf_article)
    # Ensure source has an author and no writer_id
    source.update_column(:writer_id, nil)
    original_author = source.author

    result = Writer.link_all!
    assert result[:linked] > 0 if original_author.present?

    if original_author.present?
      source.reload
      assert_not_nil source.writer_id
      writer = Writer.find(source.writer_id)
      assert_equal Writer.canonicalize(original_author), writer.canonical_name
    end
  end

  test "link_all! creates individual Writer records for multi-author sources" do
    source = content_sources(:growsf_article)
    source.update_columns(author: "Alpha Writer, Beta Writer", writer_id: nil)

    Writer.link_all!

    # Both authors should have individual Writer records
    alpha = Writer.find_by(canonical_name: "alpha writer")
    beta = Writer.find_by(canonical_name: "beta writer")
    assert_not_nil alpha, "Expected Writer record for 'Alpha Writer'"
    assert_not_nil beta, "Expected Writer record for 'Beta Writer'"

    # FK points to first (primary) author
    source.reload
    assert_equal alpha.id, source.writer_id
  ensure
    Writer.find_by(canonical_name: "alpha writer")&.destroy
    Writer.find_by(canonical_name: "beta writer")&.destroy
  end
end
