require "test_helper"

class AffinityScoreAgentTest < ActiveSupport::TestCase
  setup do
    @article = content_sources(:growsf_article)
    @unscored = content_sources(:unscored_article)
    @agent = AffinityScoreAgent.new(@article)
  end

  # Initialization
  test "initializes with content source" do
    assert_not_nil @agent
  end

  # Score response parsing
  test "parses valid JSON score response" do
    response = '{"score": 75, "reasoning": "Pro-housing content"}'
    result = @agent.send(:parse_score_response, response)

    assert_equal 75, result[:score]
    assert_equal "Pro-housing content", result[:reasoning]
  end

  test "parses JSON with markdown code blocks" do
    response = "```json\n{\"score\": 80, \"reasoning\": \"Good content\"}\n```"
    result = @agent.send(:parse_score_response, response)

    assert_equal 80, result[:score]
    assert_equal "Good content", result[:reasoning]
  end

  test "clamps score to valid range" do
    response = '{"score": 150, "reasoning": "Too high"}'
    result = @agent.send(:parse_score_response, response)
    assert_equal 100, result[:score]

    response = '{"score": -150, "reasoning": "Too low"}'
    result = @agent.send(:parse_score_response, response)
    assert_equal(-100, result[:score])
  end

  test "handles invalid JSON gracefully" do
    response = "not valid json"
    result = @agent.send(:parse_score_response, response)

    assert_equal 0, result[:score]
    assert_includes result[:reasoning], "Failed to parse"
  end

  test "handles empty response" do
    response = ""
    result = @agent.send(:parse_score_response, response)

    assert_equal 0, result[:score]
  end

  # Sentiment analysis response parsing
  test "parses valid sentiment response" do
    response = '{"sentiment": "positive", "confidence": 0.9, "commentary": "Great article!"}'
    result = AffinityScoreAgent.send(:parse_sentiment_response, response)

    assert_equal :positive, result[:sentiment]
    assert_equal 0.9, result[:confidence]
    assert_equal "Great article!", result[:commentary]
  end

  test "parses negative sentiment" do
    response = '{"sentiment": "negative", "confidence": 0.8, "commentary": "Dunking on this"}'
    result = AffinityScoreAgent.send(:parse_sentiment_response, response)

    assert_equal :negative, result[:sentiment]
  end

  test "parses neutral sentiment" do
    response = '{"sentiment": "neutral", "confidence": 0.5, "commentary": "Just sharing"}'
    result = AffinityScoreAgent.send(:parse_sentiment_response, response)

    assert_equal :neutral, result[:sentiment]
  end

  test "defaults to neutral for unknown sentiment" do
    response = '{"sentiment": "unknown", "confidence": 0.5, "commentary": "?"}'
    result = AffinityScoreAgent.send(:parse_sentiment_response, response)

    assert_equal :neutral, result[:sentiment]
  end

  test "clamps confidence to valid range" do
    response = '{"sentiment": "positive", "confidence": 1.5, "commentary": "test"}'
    result = AffinityScoreAgent.send(:parse_sentiment_response, response)
    assert_equal 1.0, result[:confidence]

    response = '{"sentiment": "positive", "confidence": -0.5, "commentary": "test"}'
    result = AffinityScoreAgent.send(:parse_sentiment_response, response)
    assert_equal 0.0, result[:confidence]
  end

  test "handles invalid sentiment JSON gracefully" do
    response = "not json"
    result = AffinityScoreAgent.send(:parse_sentiment_response, response)

    assert_equal :neutral, result[:sentiment]
    assert_equal 0.5, result[:confidence]
  end

  # Context building
  test "build_scoring_context includes content" do
    context = @agent.send(:build_scoring_context)

    assert_includes context, @article.title
    assert_includes context, @article.source_url
    assert_includes context, @article.raw_content.truncate(100)
  end

  test "build_scoring_context includes organization info when present" do
    context = @agent.send(:build_scoring_context)

    assert_includes context, "Source Organization"
    assert_includes context, "GrowSF"
    assert_includes context, "100"  # affinity score
  end

  test "build_scoring_context handles missing organization" do
    agent = AffinityScoreAgent.new(@unscored)
    context = agent.send(:build_scoring_context)

    assert_not_includes context, "Source Organization:"
  end

  # System prompts
  test "system prompt includes scoring scale" do
    assert_includes AffinityScoreAgent::SYSTEM_PROMPT, "+100"
    assert_includes AffinityScoreAgent::SYSTEM_PROMPT, "-100"
  end

  test "system prompt includes GL values" do
    assert_includes AffinityScoreAgent::SYSTEM_PROMPT, "YIMBY"
    assert_includes AffinityScoreAgent::SYSTEM_PROMPT, "housing"
    assert_includes AffinityScoreAgent::SYSTEM_PROMPT, "San Francisco"
  end

  test "sentiment prompt includes sentiment options" do
    assert_includes AffinityScoreAgent::SENTIMENT_SYSTEM_PROMPT, "POSITIVE"
    assert_includes AffinityScoreAgent::SENTIMENT_SYSTEM_PROMPT, "NEGATIVE"
    assert_includes AffinityScoreAgent::SENTIMENT_SYSTEM_PROMPT, "NEUTRAL"
  end
end
