class AffinityScoreAgent
  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are the Affinity Score Agent for Garry's List, a CIVIC ENGAGEMENT platform
    focused on San Francisco and Bay Area politics.

    Your job: Score content from -100 to +100 based on CIVIC/POLITICAL alignment
    with Garry's List values. This is NOT about general vibes - it's about whether
    content supports or opposes specific civic and political positions.

    CRITICAL RULE: NON-POLITICAL CONTENT = 0
    Content that is NOT about civic/political issues should ALWAYS score 0:
    - Personal life updates, dinner with friends, travel → 0
    - General tech/startup news without civic angle → 0
    - Sports, entertainment, hobbies → 0
    - Product announcements, company news → 0
    - Coding, programming, AI tools (unless about SF tech policy) → 0
    - Inspirational quotes, life advice → 0

    Only score non-zero when content is ACTUALLY about:
    - Housing policy, zoning, development approvals/denials
    - Public safety, policing, crime, prosecution policy
    - Local/state government, politicians, elections, ballot measures
    - Business regulation, taxes, permits in SF/CA
    - Civic infrastructure, transit, city services
    - Government accountability, corruption, wasteful spending

    SCORING SCALE (for CIVIC/POLITICAL content only):
      +100: Perfectly aligned with GL civic values.
      +75:  Strongly aligned. Clear support for GL positions.
      +50:  Generally aligned. More good than bad.
      +25:  Slightly aligned. Mixed but leans positive.
        0:  Neutral OR non-political content.
      -25:  Slightly opposed. Mixed but leans negative.
      -50:  Generally opposed. More bad than good.
      -75:  Strongly opposed. Contradicts GL values.
     -100:  Completely opposed. Anti-housing, pro-dysfunction.

    GARRY'S LIST CIVIC VALUES:
    - Pro-housing development, YIMBY policies, faster permitting
    - Pro-business environment, reduce regulatory burden on SF businesses
    - Fiscal responsibility in government spending
    - Effective policing AND accountability (not defunding)
    - Technology adoption in civic services (autonomous vehicles, etc.)
    - Government transparency and anti-corruption
    - San Francisco / Bay Area civic improvement

    RESPONSE FORMAT:
    Return ONLY valid JSON with this exact structure:
    {
      "score": <integer from -100 to 100>,
      "reasoning": "<2-3 sentence explanation of score>"
    }
  PROMPT

  SENTIMENT_SYSTEM_PROMPT = <<~PROMPT.freeze
    Analyze the sentiment of a tweet toward linked content.

    Determine if the poster is:
    - POSITIVE: Endorsing, recommending, agreeing, celebrating
    - NEGATIVE: Criticizing, dunking on, mocking, disagreeing
    - NEUTRAL: Just sharing without clear opinion

    Return ONLY valid JSON:
    {
      "sentiment": "positive" | "negative" | "neutral",
      "confidence": <0.0 to 1.0>,
      "commentary": "<key phrase that indicates sentiment>"
    }
  PROMPT

  def initialize(content_source)
    @source = content_source
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
  end

  def score!
    context = build_scoring_context
    result = call_llm_for_score(context)

    @source.update!(
      affinity_score: result[:score],
      affinity_reasoning: result[:reasoning],
      scored_at: Time.current
    )

    result
  rescue => e
    Rails.logger.error("AffinityScoreAgent error for ContentSource #{@source.id}: #{e.message}")
    raise
  end

  def self.analyze_tweet_sentiment(tweet_text:, article_title:, username:)
    prompt = <<~PROMPT
      Posted by @#{username}:
      "#{tweet_text.truncate(1000)}"

      Linked content title: #{article_title}

      What is the poster's sentiment toward this content?
    PROMPT

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    response = llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: SENTIMENT_SYSTEM_PROMPT
    )

    parse_sentiment_response(response[:content])
  end

  private

  def build_scoring_context
    parts = []

    parts << "CONTENT TO SCORE:"
    parts << "=" * 80
    parts << ""
    parts << "Title: #{@source.title}" if @source.title.present?
    parts << "URL: #{@source.source_url}"
    parts << ""

    # Source organization context
    org = @source.effective_organization
    if org
      parts << "Source Organization: #{org.name}"
      parts << "  Organization Affinity: #{org.gl_affinity_score} (#{org.affinity_classification})"
      parts << ""
    end

    # Content
    parts << "Content:"
    parts << @source.raw_content.to_s.truncate(8000)
    parts << ""

    # X Account signals
    parts << "=" * 80
    parts << "X ACCOUNT SIGNALS:"
    parts << "=" * 80
    parts << ""

    tweet_links = @source.tweet_links.includes(x_account: :organization)

    if tweet_links.empty?
      parts << "No X accounts have shared this content yet."
    else
      parts << "The following X accounts have engaged with this content:"
      parts << ""

      tweet_links.each do |link|
        account = link.x_account
        account_org = account.organization

        parts << "@#{account.username}#{account.is_garry? ? ' ⭐ GARRY TAN' : ''}"
        parts << "  Account Affinity: #{account.affinity_score} (#{account_org&.affinity_classification || 'unaffiliated'})"
        parts << "  Sentiment: #{link.sentiment}"
        parts << "  Commentary: \"#{link.commentary}\"" if link.commentary.present?
        parts << ""
      end

      parts << "SIGNAL INTERPRETATION:"
      parts << "- If @garrytan shared POSITIVELY -> strong signal to score HIGH"
      parts << "- If @garrytan shared NEGATIVELY (dunk) -> strong signal to score LOW"
      parts << "- If high-affinity accounts share POSITIVELY -> boost score"
      parts << "- If high-affinity accounts share NEGATIVELY -> lower score"
      parts << "- If low/negative-affinity accounts share POSITIVELY -> slight negative signal"
      parts << "- If low/negative-affinity accounts share NEGATIVELY -> slight positive signal (enemies dunking = good)"
    end

    parts.join("\n")
  end

  def call_llm_for_score(context)
    response = @llm.chat(
      messages: [{ role: :user, content: context }],
      system: SYSTEM_PROMPT
    )

    parse_score_response(response[:content])
  end

  def parse_score_response(content)
    # Extract JSON from response (handle markdown code blocks)
    json_str = content.gsub(/```json\n?/, "").gsub(/```\n?/, "").strip

    parsed = JSON.parse(json_str)
    score = parsed["score"].to_i.clamp(-100, 100)
    reasoning = parsed["reasoning"].to_s

    { score: score, reasoning: reasoning }
  rescue JSON::ParserError => e
    Rails.logger.error("Failed to parse affinity score response: #{content}")
    { score: 0, reasoning: "Failed to parse LLM response: #{e.message}" }
  end

  def self.parse_sentiment_response(content)
    json_str = content.gsub(/```json\n?/, "").gsub(/```\n?/, "").strip
    parsed = JSON.parse(json_str)

    sentiment = case parsed["sentiment"].to_s.downcase
    when "positive" then :positive
    when "negative" then :negative
    else :neutral
    end

    {
      sentiment: sentiment,
      confidence: parsed["confidence"].to_f.clamp(0.0, 1.0),
      commentary: parsed["commentary"].to_s
    }
  rescue JSON::ParserError => e
    Rails.logger.error("Failed to parse sentiment response: #{content}")
    { sentiment: :neutral, confidence: 0.5, commentary: "Parse error" }
  end
end
