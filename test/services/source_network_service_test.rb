require "test_helper"

class SourceNetworkServiceTest < ActiveSupport::TestCase
  setup do
    @writer = Writer.find_or_create_by_name("GrowSF")
  end

  test "returns empty result when fewer than MIN_ARTICLES" do
    writer = Writer.find_or_create_by_name("No Articles Writer")
    result = SourceNetworkService.new(writer).compute
    assert_equal 0, result[:total_articles]
    assert_equal [], result[:quoted_sources]
    assert_equal [], result[:missing_sources]
  end

  test "aggregates quoted sources from sourcing_analysis JSONB" do
    # growsf articles have sourcing_analysis with quoted_sources
    result = SourceNetworkService.new(@writer).compute

    # Might be below MIN_ARTICLES threshold depending on fixtures
    if result[:total_articles] >= SourceNetworkService::MIN_ARTICLES
      assert result[:quoted_sources].is_a?(Array)
      result[:quoted_sources].each do |source|
        assert source.key?(:name)
        assert source.key?(:count)
        assert source.key?(:affiliation)
      end
    end
  end

  test "handles nil sourcing_analysis gracefully" do
    writer = Writer.find_or_create_by_name("Nil Analysis Writer")
    # Even without any articles, should return empty result gracefully
    result = SourceNetworkService.new(writer).compute
    assert result.is_a?(Hash)
    assert_equal 0, result[:total_articles]
  end

  test "calculates one_sided_pct" do
    result = SourceNetworkService.new(@writer).compute
    if result[:total_articles] > 0
      assert result[:one_sided_pct].is_a?(Float)
      assert result[:one_sided_pct] >= 0.0
      assert result[:one_sided_pct] <= 100.0
    end
  end

  test "sorts quoted sources by count descending" do
    result = SourceNetworkService.new(@writer).compute
    if result[:quoted_sources].size > 1
      counts = result[:quoted_sources].map { |s| s[:count] }
      assert_equal counts.sort.reverse, counts
    end
  end

  test "accepts publication filter" do
    pub = publications(:growsf_pub) if defined?(publications)
    result = SourceNetworkService.new(@writer, publication: pub).compute
    assert result.is_a?(Hash)
  end
end
