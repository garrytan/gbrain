require "test_helper"

class ContentSourceRagTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # chunk_header
  # ─────────────────────────────────────────────────────────

  test "chunk_header for article includes type, title, author, publication" do
    source = content_sources(:growsf_article)
    header = source.chunk_header

    assert_includes header, "[Article]"
    assert_includes header, "Housing Wins in SF"
    assert_includes header, "GrowSF"
  end

  test "chunk_header for tweet includes @username" do
    source = content_sources(:garry_tweet)
    header = source.chunk_header

    assert_includes header, "[Tweet]"
    assert_includes header, "@garrytan"
  end

  test "chunk_header for blog_post includes Garry's List label" do
    source = content_sources(:garryslist_housing_post)
    header = source.chunk_header

    assert_includes header, "[Garry's List]"
    assert_includes header, "Why Housing Matters"
  end

  test "chunk_header for pdf includes type and title" do
    source = content_sources(:housing_policy_pdf)
    header = source.chunk_header

    assert_includes header, "[PDF]"
    assert_includes header, "San Francisco Housing Element 2024"
    assert_includes header, "SF Planning Department"
  end

  test "chunk_header for youtube includes type and title" do
    source = content_sources(:housing_debate_video)
    header = source.chunk_header

    assert_includes header, "[YouTube]"
    assert_includes header, "SF Board of Supervisors Housing Debate"
  end

  test "chunk_header handles nil title and author gracefully" do
    source = ContentSource.new(
      source_url: "https://example.com/no-meta",
      source_type: :article
    )
    header = source.chunk_header

    assert_includes header, "[Article]"
    assert_not_includes header, "nil"
  end

  test "chunk_header truncates long titles" do
    source = ContentSource.new(
      source_url: "https://example.com/long-title",
      source_type: :article,
      title: "A" * 200
    )
    header = source.chunk_header

    assert header.length < 250, "Header should truncate long titles"
    assert_includes header, "..."
  end

  test "chunk_header includes publication date" do
    source = content_sources(:growsf_article)
    header = source.chunk_header

    # published_at is 2.days.ago — should include month/year
    assert_match(/[A-Z][a-z]{2} \d{4}/, header)
  end

  # ─────────────────────────────────────────────────────────
  # clean_pdf_content
  # ─────────────────────────────────────────────────────────

  test "clean_pdf_content removes page numbers" do
    source = ContentSource.new(source_url: "https://example.com/pdf", source_type: :pdf_document)
    text = "Content here.\nPage 1 of 10\nMore content.\n5\nFinal content."
    result = source.send(:clean_pdf_content, text)

    assert_not_includes result, "Page 1 of 10"
    assert_not_includes result, "\n5\n"
    assert_includes result, "Content here."
    assert_includes result, "More content."
    assert_includes result, "Final content."
  end

  test "clean_pdf_content removes horizontal rules" do
    source = ContentSource.new(source_url: "https://example.com/pdf", source_type: :pdf_document)
    text = "Content.\n---\nMore.\n===\nEnd."
    result = source.send(:clean_pdf_content, text)

    assert_not_includes result, "---"
    assert_not_includes result, "==="
    assert_includes result, "Content."
    assert_includes result, "More."
  end

  test "clean_pdf_content collapses excessive newlines" do
    source = ContentSource.new(source_url: "https://example.com/pdf", source_type: :pdf_document)
    text = "Paragraph one.\n\n\n\n\nParagraph two."
    result = source.send(:clean_pdf_content, text)

    assert_not_includes result, "\n\n\n"
    assert_includes result, "Paragraph one.\n\nParagraph two."
  end

  # ─────────────────────────────────────────────────────────
  # clean_transcript
  # ─────────────────────────────────────────────────────────

  test "clean_transcript removes bracketed timestamps" do
    source = ContentSource.new(source_url: "https://example.com/yt", source_type: :youtube_video)
    text = "[0:15] Hello and welcome. [1:30:45] Let's talk about housing."
    result = source.send(:clean_transcript, text)

    assert_not_includes result, "[0:15]"
    assert_not_includes result, "[1:30:45]"
    assert_includes result, "Hello and welcome."
    assert_includes result, "Let's talk about housing."
  end

  test "clean_transcript removes parenthesized timestamps" do
    source = ContentSource.new(source_url: "https://example.com/yt", source_type: :youtube_video)
    text = "(0:15) First point. (10:30) Second point."
    result = source.send(:clean_transcript, text)

    assert_not_includes result, "(0:15)"
    assert_not_includes result, "(10:30)"
    assert_includes result, "First point."
  end

  test "clean_transcript removes filler annotations" do
    source = ContentSource.new(source_url: "https://example.com/yt", source_type: :youtube_video)
    text = "The mayor said [pause] that housing [laughter] is important."
    result = source.send(:clean_transcript, text)

    assert_not_includes result, "[pause]"
    assert_not_includes result, "[laughter]"
    assert_includes result, "The mayor said"
    assert_includes result, "that housing"
  end

  test "clean_transcript normalizes whitespace" do
    source = ContentSource.new(source_url: "https://example.com/yt", source_type: :youtube_video)
    text = "Multiple   spaces   in   text"
    result = source.send(:clean_transcript, text)

    assert_not_includes result, "   "
  end

  # ─────────────────────────────────────────────────────────
  # ai_readable_content integration with cleaning
  # ─────────────────────────────────────────────────────────

  test "ai_readable_content cleans article content via ArticleContentCleanerService" do
    source = content_sources(:growsf_article)
    source.update_columns(clean_content: nil, raw_content: "# Article\n\nContent here\n\n---\nFooter text")

    # ArticleContentCleanerService is a real service, should clean the content
    result = source.ai_readable_content
    assert result.present?, "Should return cleaned content"
  end

  test "ai_readable_content cleans PDF content" do
    source = content_sources(:housing_policy_pdf)
    source.update_columns(raw_content: "Real content.\nPage 1 of 5\n2\nMore content.")

    result = source.ai_readable_content
    assert_not_includes result, "Page 1 of 5"
    assert_includes result, "Real content."
  end

  test "ai_readable_content cleans YouTube transcript" do
    source = content_sources(:housing_debate_video)
    source.update_columns(raw_content: "[0:15] Welcome to the debate. [1:30] Today we discuss housing.")

    result = source.ai_readable_content
    assert_not_includes result, "[0:15]"
    assert_includes result, "Welcome to the debate."
  end
end
