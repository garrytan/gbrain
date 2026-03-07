require "test_helper"

class ExcerptRendererTest < ActiveSupport::TestCase
  setup do
    @post = posts(:multi_bundle_post)
    @bundle = content_bundles(:main_test_bundle)
  end

  # ─────────────────────────────────────────────────────────
  # Basic rendering
  # ─────────────────────────────────────────────────────────

  test "render returns styled aside element" do
    result = ExcerptRenderer.render("Test excerpt text")

    assert_includes result, "<aside"
    assert_includes result, "Test excerpt text"
    assert_includes result, "bg-amber-50"
    assert_includes result, "border-amber-300"
  end

  test "render wraps text in quotes" do
    result = ExcerptRenderer.render("The quoted text")

    assert_includes result, '"The quoted text"'
  end

  test "render strips leading and trailing quotes" do
    result = ExcerptRenderer.render('"Already quoted text"')

    # Should not have double quotes
    assert_includes result, '"Already quoted text"'
    refute_includes result, '""Already'
    refute_includes result, 'text""'
  end

  test "render sanitizes HTML in text" do
    result = ExcerptRenderer.render("<script>alert('xss')</script>")

    refute_includes result, "<script>"
    refute_includes result, "</script>"
  end

  # ─────────────────────────────────────────────────────────
  # Attribution building
  # ─────────────────────────────────────────────────────────

  test "build_attribution with full info" do
    source_info = {
      author: "Paul Graham",
      title: "How to Do Great Work",
      url: "https://paulgraham.com/greatwork.html",
      domain: "paulgraham.com"
    }

    result = ExcerptRenderer.build_attribution(source_info)

    assert_includes result, "Paul Graham"
    assert_includes result, "How to Do Great Work"
    assert_includes result, "paulgraham.com"
    assert_includes result, "—"  # Attribution dash
    assert_includes result, 'href="https://paulgraham.com/greatwork.html"'
  end

  test "build_attribution with no author" do
    source_info = {
      author: nil,
      title: "Article Title",
      url: "https://example.com",
      domain: "example.com"
    }

    result = ExcerptRenderer.build_attribution(source_info)

    assert_includes result, "Article Title"
    assert_includes result, "example.com"
    refute_includes result, ", ," # No empty author slot
  end

  test "build_attribution with no title" do
    source_info = {
      author: "Jane Smith",
      title: nil,
      url: "https://example.com",
      domain: "example.com"
    }

    result = ExcerptRenderer.build_attribution(source_info)

    assert_includes result, "Jane Smith"
    assert_includes result, "example.com"
    # Domain should be linked when no title
    assert_includes result, 'href="https://example.com"'
  end

  test "build_attribution with only domain" do
    source_info = {
      author: nil,
      title: nil,
      url: "https://example.com",
      domain: "example.com"
    }

    result = ExcerptRenderer.build_attribution(source_info)

    assert_includes result, "example.com"
    # Domain should be linked
    assert_includes result, 'href="https://example.com"'
  end

  test "build_attribution returns empty for nil source_info" do
    result = ExcerptRenderer.build_attribution(nil)

    assert_equal "", result
  end

  test "build_attribution returns empty for empty source_info" do
    result = ExcerptRenderer.build_attribution({})

    assert_equal "", result
  end

  test "build_attribution escapes HTML in author" do
    source_info = {
      author: "<script>bad</script>",
      title: nil,
      url: nil,
      domain: nil
    }

    result = ExcerptRenderer.build_attribution(source_info)

    refute_includes result, "<script>"
    assert_includes result, "&lt;script&gt;"
  end

  # ─────────────────────────────────────────────────────────
  # Article lookup
  # ─────────────────────────────────────────────────────────

  test "render with article_id finds source from bundle" do
    # Article ID 1 should be paul_graham_great_work from the fixtures
    result = ExcerptRenderer.render("Test text", article_id: 1, bundle: @bundle)

    assert_includes result, "Paul Graham"
  end

  test "render with post finds sources from all bundles" do
    # The multi_bundle_post has both main_test_bundle and associated_test_bundle
    result = ExcerptRenderer.render("Test text", article_id: 1, post: @post)

    # Should find the first article across all bundles
    assert_includes result, "Paul Graham"
  end

  test "render with article_id finds rag_discovered source from bundle" do
    # Use the dedicated rag_discovery_test_bundle which has:
    # linked_article items at positions 1 and 2, rag_discovered at position 3
    rag_bundle = content_bundles(:rag_discovery_test_bundle)
    result = ExcerptRenderer.render("Test text", article_id: 3, bundle: rag_bundle)

    # Should find the rag_discovered PDF and show domain as attribution
    assert_includes result, "storage.courtlistener.com"
    assert_includes result, 'href="https://storage.courtlistener.com/recap/test-case.pdf"'
  end

  test "render with invalid article_id has no attribution" do
    result = ExcerptRenderer.render("Test text", article_id: 999, bundle: @bundle)

    # Should render the excerpt but without attribution
    assert_includes result, "Test text"
    refute_includes result, "—"
  end

  test "render without article_id has no attribution" do
    result = ExcerptRenderer.render("Just the quote")

    assert_includes result, "Just the quote"
    refute_includes result, "—"
  end

  # ─────────────────────────────────────────────────────────
  # Author normalization
  # ─────────────────────────────────────────────────────────

  test "build_attribution normalizes JSON array author to first real name" do
    source_info = {
      author: '["Susan Dyer Reynolds", "adminnewspack"]',
      title: "Test Article",
      url: "https://example.com",
      domain: "example.com"
    }

    result = ExcerptRenderer.build_attribution(source_info)

    assert_includes result, "Susan Dyer Reynolds"
    refute_includes result, "adminnewspack"
    refute_includes result, "["
  end

  # ─────────────────────────────────────────────────────────
  # Speaker override
  # ─────────────────────────────────────────────────────────

  test "render with speaker override replaces article author" do
    result = ExcerptRenderer.render("This isn't a wealth tax", article_id: 1, speaker: "David Kramer", bundle: @bundle)

    assert_includes result, "David Kramer"
    refute_includes result, "Paul Graham"
    assert_includes result, "This isn\u2019t a wealth tax"
  end

  test "render with speaker and no article_id shows speaker with no other attribution" do
    result = ExcerptRenderer.render("Some quote text", speaker: "Someone Special")

    assert_includes result, "Someone Special"
    assert_includes result, "Some quote text"
    assert_includes result, "—"
  end

  # ─────────────────────────────────────────────────────────
  # Inline markdown rendering
  # ─────────────────────────────────────────────────────────

  test "render converts markdown links to anchor tags" do
    result = ExcerptRenderer.render("Here is a [link](https://example.com) in a quote")

    assert_includes result, '<a href="https://example.com"'
    assert_includes result, ">link</a>"
    refute_includes result, "[link]"
  end

  test "render converts bold and italic markdown" do
    result = ExcerptRenderer.render("Some **bold** and *italic* text")

    assert_includes result, "<strong>bold</strong>"
    assert_includes result, "<em>italic</em>"
  end

  test "render autolinks bare URLs" do
    result = ExcerptRenderer.render("Visit https://example.com for more")

    assert_includes result, '<a href="https://example.com"'
    assert_includes result, "https://example.com</a>"
  end

  test "render sanitizes javascript: URIs in markdown links" do
    result = ExcerptRenderer.render("[click me](javascript:alert(1))")

    refute_includes result, "javascript:"
    refute_includes result, "alert(1)"
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────────────

  test "render handles empty text" do
    result = ExcerptRenderer.render("")

    assert_includes result, '""'  # Just the quotes
  end

  test "render handles smart quotes in text" do
    result = ExcerptRenderer.render("\u201CSmart quotes\u201D")

    # Should strip these too
    assert_includes result, "Smart quotes"
  end
end
