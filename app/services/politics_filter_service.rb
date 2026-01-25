# Uses Claude Sonnet 4.5 to classify tweets as political/civic or not
# Filters out YC, personal, tech startup, and random content
class PoliticsFilterService
  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a content classifier for Garry's List, a CIVIC ENGAGEMENT platform
    focused on San Francisco and Bay Area politics.

    Your job: Determine if a tweet is about POLITICS or CIVIC ISSUES.

    INCLUDE (is_political = true):
    - Housing policy, zoning, YIMBY/NIMBY debates, development approvals
    - Local/state government, politicians, elections, ballot measures
    - Public safety, policing, crime policy, prosecution
    - City services, transit, infrastructure
    - Government accountability, spending, corruption
    - Business regulation, taxes, permits in SF/CA context
    - Homelessness policy, drug policy
    - Education policy (school boards, funding, curriculum debates)
    - Environmental policy with local impact
    - Civic activism, community organizing
    - Political commentary on SF/CA/US governance

    EXCLUDE (is_political = false):
    - Y Combinator, startups, venture capital, founder advice
    - Tech products, AI tools, programming, coding
    - Personal updates, travel, food, workouts, family
    - Motivational quotes, life advice, philosophy
    - Sports, entertainment, movies, books
    - General tech industry news (unless about regulation/policy)
    - Crypto/web3 (unless about regulation)
    - Company announcements, hiring, product launches
    - Random observations, jokes, memes
    - Replies that are just "lol" or brief reactions

    RESPONSE FORMAT:
    Return ONLY valid JSON with this exact structure:
    {
      "is_political": true | false,
      "category": "<brief category: housing, safety, elections, personal, tech, etc>",
      "reason": "<10-15 word explanation>"
    }
  PROMPT

  BATCH_SIZE = 10  # Process tweets in batches for efficiency

  attr_reader :verbose

  def initialize(verbose: false)
    @verbose = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    @stats = { political: 0, non_political: 0, errors: 0 }
  end

  # Filter a list of tweets, returning only political ones
  def filter_tweets(tweets, username: "garrytan")
    political_tweets = []
    total = tweets.count

    tweets.each_with_index do |tweet, idx|
      tweet_id = tweet["id_str"] || tweet.dig("_original", "id")
      tweet_url = "https://x.com/#{username}/status/#{tweet_id}"
      tweet_date = tweet.dig("_original", "created_at")
      date_str = tweet_date ? Time.parse(tweet_date).strftime("%m/%d %H:%M") : "?"

      result = classify_tweet(tweet)
      if result[:is_political]
        political_tweets << tweet
        @stats[:political] += 1
        log "[#{idx + 1}/#{total}] [#{date_str}] INCLUDED (#{result[:category]})"
        log "    #{tweet_url}"
        log "    #{tweet['full_text']&.gsub(/\s+/, ' ')&.truncate(60)}"
      else
        @stats[:non_political] += 1
        log "[#{idx + 1}/#{total}] [#{date_str}] excluded (#{result[:category]})"
        log "    #{tweet_url}"
        log "    #{tweet['full_text']&.gsub(/\s+/, ' ')&.truncate(60)}"
      end
    end

    log "[Filter] Complete: #{@stats[:political]} political, #{@stats[:non_political]} excluded, #{@stats[:errors]} errors"
    political_tweets
  end

  # Classify a single tweet
  def classify_tweet(tweet)
    text = tweet["full_text"] || tweet.dig("core", "text") || ""

    prompt = <<~PROMPT
      Classify this tweet:

      "#{text.truncate(2000)}"

      Is this about politics or civic issues?
    PROMPT

    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: SYSTEM_PROMPT
    )

    parse_response(response[:content])
  rescue => e
    log "[Filter] Error classifying tweet: #{e.message}"
    @stats[:errors] += 1
    # Default to including on error to avoid losing content
    { is_political: true, category: "error", reason: e.message }
  end

  # Clean up existing tweets in the database that aren't political
  def cleanup_existing_tweets!
    garry_tweets = ContentSource.where(source_type: :tweet)
      .where("metadata->>'author_username' = ?", "garrytan")

    deleted_count = 0
    kept_count = 0

    garry_tweets.find_each do |source|
      # Create a tweet-like hash from the source
      tweet_data = {
        "full_text" => source.raw_content,
        "id_str" => source.metadata&.dig("tweet_id")
      }

      result = classify_tweet(tweet_data)

      if result[:is_political]
        kept_count += 1
        log "[Cleanup] Kept (#{result[:category]}): #{source.raw_content&.truncate(60)}"
      else
        deleted_count += 1
        log "[Cleanup] Deleting (#{result[:category]}): #{source.raw_content&.truncate(60)}"

        # Delete associated records first (foreign key constraints)
        ContentBundle.where(root_content_source: source).destroy_all
        ContentBundleItem.where(content_source: source).destroy_all
        TweetLink.where(tweet: source).destroy_all  # Where this is the tweet side
        TweetLink.where(linked_content: source).destroy_all  # Where this is the linked content side

        source.destroy!
      end

      # Rate limit to avoid hitting API limits
      sleep(0.1)
    end

    log "[Cleanup] Complete: #{kept_count} kept, #{deleted_count} deleted"
    { kept: kept_count, deleted: deleted_count }
  end

  # Preview which existing tweets would be deleted
  def preview_cleanup
    garry_tweets = ContentSource.where(source_type: :tweet)
      .where("metadata->>'author_username' = ?", "garrytan")

    results = { keep: [], delete: [] }

    garry_tweets.find_each do |source|
      tweet_data = { "full_text" => source.raw_content }
      result = classify_tweet(tweet_data)

      entry = {
        id: source.id,
        text: source.raw_content&.truncate(100),
        category: result[:category],
        reason: result[:reason]
      }

      if result[:is_political]
        results[:keep] << entry
      else
        results[:delete] << entry
      end

      sleep(0.1)
    end

    results
  end

  private

  def parse_response(content)
    # Extract JSON from response (handle markdown code blocks)
    json_str = content.gsub(/```json\n?/, "").gsub(/```\n?/, "").strip

    parsed = JSON.parse(json_str)
    {
      is_political: parsed["is_political"] == true,
      category: parsed["category"].to_s,
      reason: parsed["reason"].to_s
    }
  rescue JSON::ParserError => e
    Rails.logger.error("Failed to parse politics filter response: #{content}")
    # Default to including on parse error
    { is_political: true, category: "parse_error", reason: e.message }
  end

  def log(message)
    if verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info message
  end
end
