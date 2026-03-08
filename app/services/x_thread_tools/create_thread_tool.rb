module XThreadTools
  class CreateThreadTool < BaseTool
    def self.name
      "create_thread"
    end

    def self.description(posting_mode: "auto", max_tweet_chars: nil, target_tweet_count: nil)
      char_limit = max_tweet_chars || 280
      count_str = target_tweet_count ? "exactly #{target_tweet_count}" : "3-8"
      base = "Compile your research and design into a structured thread. This is the TERMINAL tool — " \
        "calling it ends the design loop and returns the thread. Each tweet must be ≤#{char_limit} weighted characters. " \
        "The thread must have #{count_str} tweets, and the last tweet must include the article link."
      base += " Do NOT set quote_tweet_url — the X API blocks it for automated accounts." if posting_mode == "auto"
      base
    end

    def self.input_schema(posting_mode: "auto", max_tweet_chars: nil, target_tweet_count: nil)
      char_limit = max_tweet_chars || 280
      count_str = target_tweet_count ? "exactly #{target_tweet_count}" : "3-8"
      tweet_properties = {
        text: { type: "string", description: "Tweet text (max #{char_limit} weighted chars)" },
        media_content_media_ids: {
          type: "array",
          items: { type: "integer" },
          description: "ContentMedia IDs to attach (from available media catalog)"
        },
        card_url: {
          type: "string",
          description: "URL to generate a link card preview"
        }
      }

      # Only include quote_tweet_url in manual mode
      if posting_mode == "manual"
        tweet_properties[:quote_tweet_url] = {
          type: "string",
          description: "URL of tweet to quote (https://x.com/user/status/ID)"
        }
      end

      {
        type: "object",
        properties: {
          tweets: {
            type: "array",
            items: {
              type: "object",
              properties: tweet_properties,
              required: ["text"]
            },
            description: "Array of #{count_str} tweets in thread order"
          },
          thread_rationale: {
            type: "string",
            description: "Brief explanation of your design choices: opener archetype, thread arc, key hooks"
          }
        },
        required: ["tweets", "thread_rationale"]
      }
    end

    def self.to_tool_definition(posting_mode: "auto", max_tweet_chars: nil, target_tweet_count: nil)
      {
        name: name,
        description: description(posting_mode: posting_mode, max_tweet_chars: max_tweet_chars, target_tweet_count: target_tweet_count),
        input_schema: input_schema(posting_mode: posting_mode, max_tweet_chars: max_tweet_chars, target_tweet_count: target_tweet_count)
      }
    end

    def initialize(user:, posting_mode: "auto", max_tweet_chars: nil, target_tweet_count: nil)
      super(user: user)
      @posting_mode = posting_mode
      @max_tweet_chars = max_tweet_chars || 280
      @target_tweet_count = target_tweet_count
    end

    def call(input)
      tweets = input["tweets"] || input[:tweets] || []
      rationale = input["thread_rationale"] || input[:thread_rationale] || ""

      errors = validate_thread(tweets)
      return "Thread validation failed:\n#{errors.join("\n")}" if errors.any?

      # Return structured JSON for the service to parse
      {
        tweets: tweets.each_with_index.map do |t, i|
          tweet = {
            "position" => i,
            "text" => t["text"] || t[:text],
            "media_content_media_ids" => t["media_content_media_ids"] || t[:media_content_media_ids] || [],
            "card_url" => t["card_url"] || t[:card_url],
            "x_tweet_id" => nil,
            "posted_at" => nil
          }
          # Only include quote_tweet_url in manual mode
          if @posting_mode == "manual"
            tweet["quote_tweet_url"] = t["quote_tweet_url"] || t[:quote_tweet_url]
          end
          tweet
        end,
        rationale: rationale
      }.to_json
    end

    private

    def validate_thread(tweets)
      errors = []

      min_count = @target_tweet_count || 3
      max_count = @target_tweet_count || 8

      if tweets.length < min_count
        errors << "Thread must have at least #{min_count} tweets (got #{tweets.length})"
      end

      if tweets.length > max_count
        errors << "Thread must have at most #{max_count} tweets (got #{tweets.length})"
      end

      tweets.each_with_index do |tweet, i|
        text = tweet["text"] || tweet[:text] || ""
        char_count = weighted_char_count(text)
        if char_count > @max_tweet_chars
          errors << "Tweet #{i + 1} is #{char_count} chars (max #{@max_tweet_chars}): #{text.truncate(50)}"
        end
      end

      if @posting_mode == "manual"
        # Check for duplicate quote tweet URLs (only relevant in manual mode)
        quote_urls = tweets.map { |t| t["quote_tweet_url"] || t[:quote_tweet_url] }.compact
        if quote_urls.length != quote_urls.uniq.length
          dupes = quote_urls.tally.select { |_, c| c > 1 }.keys
          errors << "Duplicate quote_tweet_url (each quote must appear once): #{dupes.join(', ')}"
        end
      else
        # Auto mode: reject any quote tweet URLs
        quote_urls = tweets.map { |t| t["quote_tweet_url"] || t[:quote_tweet_url] }.compact
        if quote_urls.any?
          errors << "Auto mode threads cannot use quote_tweet_url (X API blocks it for automated accounts)"
        end
      end

      # Check for duplicate media IDs
      all_media_ids = tweets.flat_map { |t| t["media_content_media_ids"] || t[:media_content_media_ids] || [] }
      if all_media_ids.length != all_media_ids.uniq.length
        dupes = all_media_ids.tally.select { |_, c| c > 1 }.keys
        errors << "Duplicate media_content_media_ids (each image must appear once): #{dupes.join(', ')}"
      end

      # Check last tweet has the garryslist.org article link (text or card_url)
      last_tweet = tweets.last
      last_text = (last_tweet&.dig("text") || last_tweet&.dig(:text) || "")
      last_card = (last_tweet&.dig("card_url") || last_tweet&.dig(:card_url) || "")
      unless (last_text + " " + last_card).include?("garryslist.org")
        errors << "Last tweet must include the garryslist.org article link (not just any URL)"
      end

      errors
    end

    # Approximate weighted char count.
    # Server-side validation uses twitter-text gem when available.
    def weighted_char_count(text)
      return 0 if text.blank?

      # Replace URLs with 23-char placeholder (t.co wrapping)
      normalized = text.gsub(%r{https?://\S+}, "x" * 23)

      # Count: each emoji/CJK = 2, everything else = 1
      count = 0
      normalized.each_char do |c|
        if c.ord > 0xFFFF || (c.ord >= 0x2600 && c.ord <= 0x27BF) || (c.ord >= 0x1F000)
          count += 2
        elsif c.ord >= 0x4E00 && c.ord <= 0x9FFF  # CJK
          count += 2
        else
          count += 1
        end
      end
      count
    end
  end
end
