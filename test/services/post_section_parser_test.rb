require "test_helper"

class PostSectionParserTest < ActiveSupport::TestCase
  test "parse splits body by h2 headers" do
    body = "## Section One\n\nFirst content.\n\n## Section Two\n\nSecond content.\n\n## Section Three\n\nThird content."
    sections = PostSectionParser.parse(body)

    assert_equal 3, sections.length
    assert_equal "Section One", sections[0][:header]
    assert_equal "Section Two", sections[1][:header]
    assert_equal "Section Three", sections[2][:header]
    assert_equal 2, sections[0][:header_level]
    assert_includes sections[0][:content], "First content"
  end

  test "parse splits body by h3 headers" do
    body = "### Sub One\n\nContent A.\n\n### Sub Two\n\nContent B."
    sections = PostSectionParser.parse(body)

    assert_equal 2, sections.length
    assert_equal "Sub One", sections[0][:header]
    assert_equal "Sub Two", sections[1][:header]
    assert_equal 3, sections[0][:header_level]
    assert_equal 3, sections[1][:header_level]
  end

  test "parse splits on mixed h2 and h3 headers" do
    body = "## Main Section\n\nIntro.\n\n### Subsection\n\nDetails.\n\n## Another Section\n\nMore content."
    sections = PostSectionParser.parse(body)

    assert_equal 3, sections.length
    assert_equal "Main Section", sections[0][:header]
    assert_equal 2, sections[0][:header_level]
    assert_equal "Subsection", sections[1][:header]
    assert_equal 3, sections[1][:header_level]
    assert_equal "Another Section", sections[2][:header]
    assert_equal 2, sections[2][:header_level]
  end

  test "parse handles body with no headers" do
    body = "Just a paragraph with no headers.\n\nAnother paragraph."
    sections = PostSectionParser.parse(body)

    assert_equal 1, sections.length
    assert_nil sections[0][:header]
    assert_nil sections[0][:header_level]
    assert_includes sections[0][:content], "Just a paragraph"
  end

  test "parse returns empty array for nil body" do
    assert_equal [], PostSectionParser.parse(nil)
  end

  test "parse returns empty array for empty string" do
    assert_equal [], PostSectionParser.parse("")
  end

  test "parse preserves header line in section content" do
    body = "## My Header\n\nBody text here."
    sections = PostSectionParser.parse(body)

    assert_equal 1, sections.length
    assert_includes sections[0][:content], "## My Header"
    assert_includes sections[0][:content], "Body text here"
  end

  test "parse handles content before first header" do
    body = "Preamble text.\n\n## First Section\n\nSection content."
    sections = PostSectionParser.parse(body)

    assert_equal 2, sections.length
    assert_nil sections[0][:header]
    assert_includes sections[0][:content], "Preamble text"
    assert_equal "First Section", sections[1][:header]
  end

  test "parse does not split on h4 or deeper headers" do
    body = "## Main\n\nContent.\n\n#### Deep Header\n\nStill part of main."
    sections = PostSectionParser.parse(body)

    assert_equal 1, sections.length
    assert_equal "Main", sections[0][:header]
    assert_includes sections[0][:content], "#### Deep Header"
    assert_includes sections[0][:content], "Still part of main"
  end
end
