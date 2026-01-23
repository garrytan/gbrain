require "test_helper"

class OrganizationMatcherTest < ActiveSupport::TestCase
  setup do
    @growsf = organizations(:growsf)
    @cayimby = organizations(:ca_yimby)

    # Add URL patterns to fixtures for testing
    @growsf.update!(url_patterns: [
      { "type" => "domain", "pattern" => "growsf.org" }
    ])
    @cayimby.update!(url_patterns: [
      { "type" => "domain", "pattern" => "cayimby.org" },
      { "type" => "regex", "pattern" => "substack\\.com/@cayimby" }
    ])
  end

  # Domain matching
  test "find_for_url matches exact domain" do
    result = OrganizationMatcher.find_for_url("https://growsf.org/news/article")
    assert_equal @growsf, result
  end

  test "find_for_url matches domain with www prefix" do
    result = OrganizationMatcher.find_for_url("https://www.growsf.org/news/article")
    assert_equal @growsf, result
  end

  test "find_for_url matches domain case-insensitively" do
    result = OrganizationMatcher.find_for_url("https://GROWSF.ORG/news")
    assert_equal @growsf, result
  end

  test "find_for_url returns nil for unmatched domain" do
    result = OrganizationMatcher.find_for_url("https://example.com/article")
    assert_nil result
  end

  # Regex matching
  test "find_for_url matches regex pattern" do
    result = OrganizationMatcher.find_for_url("https://substack.com/@cayimby/article")
    assert_equal @cayimby, result
  end

  test "find_for_url regex is case insensitive" do
    result = OrganizationMatcher.find_for_url("https://SUBSTACK.COM/@CAYIMBY/article")
    assert_equal @cayimby, result
  end

  # Wildcard domain matching
  test "domain_matches? handles wildcard patterns" do
    assert OrganizationMatcher.domain_matches?("foo.substack.com", "*.substack.com")
    assert OrganizationMatcher.domain_matches?("bar.substack.com", "*.substack.com")
    assert OrganizationMatcher.domain_matches?("substack.com", "*.substack.com")
    assert_not OrganizationMatcher.domain_matches?("example.com", "*.substack.com")
  end

  test "domain_matches? handles exact patterns" do
    assert OrganizationMatcher.domain_matches?("growsf.org", "growsf.org")
    assert OrganizationMatcher.domain_matches?("www.growsf.org", "growsf.org")
    assert_not OrganizationMatcher.domain_matches?("notgrowsf.org", "growsf.org")
  end

  # Edge cases
  test "find_for_url handles nil url" do
    assert_nil OrganizationMatcher.find_for_url(nil)
  end

  test "find_for_url handles blank url" do
    assert_nil OrganizationMatcher.find_for_url("")
  end

  test "find_for_url handles invalid url" do
    assert_nil OrganizationMatcher.find_for_url("not a url")
  end

  test "domain_matches? handles nil inputs" do
    assert_not OrganizationMatcher.domain_matches?(nil, "growsf.org")
    assert_not OrganizationMatcher.domain_matches?("growsf.org", nil)
    assert_not OrganizationMatcher.domain_matches?(nil, nil)
  end

  # Match details
  test "match_details returns organization and pattern info" do
    result = OrganizationMatcher.match_details("https://growsf.org/news")

    assert_not_nil result
    assert_equal @growsf, result[:organization]
    assert_equal "domain", result[:pattern_type]
    assert_equal "growsf.org", result[:pattern]
    assert_equal 100, result[:affinity_score]
  end

  test "match_details returns nil for no match" do
    result = OrganizationMatcher.match_details("https://example.com/article")
    assert_nil result
  end

  # Suggest patterns
  test "suggest_patterns_for_publication suggests domain patterns" do
    publication = publications(:growsf_pub)

    suggestions = OrganizationMatcher.suggest_patterns_for_publication(publication)
    assert suggestions.is_a?(Array)
    assert_equal 1, suggestions.length  # All content from growsf.org
    assert_equal "domain", suggestions.first["type"]
    assert_equal "growsf.org", suggestions.first["pattern"]
    assert_equal 2, suggestions.first["example_count"]  # 2 articles from growsf.org
  end

  test "suggest_patterns_for_publication returns empty for publication with no content" do
    publication = publications(:inactive_pub)
    suggestions = OrganizationMatcher.suggest_patterns_for_publication(publication)
    assert_equal [], suggestions
  end
end
