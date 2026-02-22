# Batch classifies unclassified ChatMessages into Channels using Haiku LLM.
#
# Processing pipeline:
#   load unclassified user messages (classified_at IS NULL, role = 'user')
#     │
#     ├─ batch via Haiku (cheap, fast)
#     │    system_prompt + formatted messages
#     │
#     └─ update each: channel_id + classified_at
#          nil channel_id = "other/unclear", classified_at always set
#
# Entry points:
#   classify_conversation(conversation) — classify a single conversation's messages
#   classify_pending(limit: 500)        — backfill: classify all unclassified messages
#
class ChatMessageClassifierService
  include ChannelClassifier

  def initialize(verbose: false)
    @verbose = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    @channels = nil
    @ignored_channel = nil
  end

  # Classify unclassified user messages in a single conversation
  def classify_conversation(conversation)
    messages = conversation.chat_messages
      .where(role: "user", classified_at: nil)
      .order(created_at: :asc)
      .to_a

    return { total: 0, classified: 0 } if messages.empty?

    load_channels!
    classify_messages(messages)
  end

  # Backfill: classify all unclassified user messages across all conversations
  def classify_pending(limit: 500)
    pending = ChatMessage.where(role: "user", classified_at: nil)
      .order(created_at: :asc)
      .limit(limit)
      .to_a

    return { total: 0, classified: 0 } if pending.empty?

    load_channels!

    batch_size = 15
    stats = { total: pending.size, classified: 0, batches: 0 }

    pending.each_slice(batch_size) do |batch|
      stats[:batches] += 1
      results = classify_batch(batch)

      batch.each_with_index do |message, i|
        result = results[i] || { channel_name: nil, confidence: "low", reasoning: "Parse error" }
        channel = resolve_channel(result[:channel_name])

        message.update!(
          channel_id: channel&.id,
          classified_at: Time.current
        )
        stats[:classified] += 1
      end

      if @verbose
        pct = (stats[:classified].to_f / stats[:total] * 100).round(1)
        log "  [#{stats[:classified]}/#{stats[:total]}] (#{pct}%)"
      end
    end

    log "Done: #{stats[:classified]} messages classified" if @verbose
    stats
  end

  private

  def system_prompt
    <<~PROMPT
      You are classifying chat messages from users of Garry's List, a civic engagement platform.

      For each message, classify it into ONE of these channels, or "ignored" if clearly non-political.

      IMPORTANT: You MUST use the EXACT channel names from this list. Do not invent or modify names.

      CHANNELS (use these exact names):
      #{channel_list_for_prompt}

      SPECIAL VALUES:
      - "ignored": Message is clearly not political/civic (pure tech, personal life, jokes, food, etc.)
      - null: Message is borderline/unclear - might be political but you're not sure

      For each message, return:
      1. channel: channel name from the list above, "ignored", or null
      2. confidence: "high" if very sure, "medium" if reasonably confident, "low" if uncertain
      3. reasoning: 1 sentence why

      ASSIGN A CHANNEL for:
      - Questions about politics at any level (local, state, federal, international)
      - Policy discussions (taxes, housing, crime, regulation, trade, immigration)
      - Questions about politicians, candidates, or elections
      - Civic engagement, voting, calls to action
      - Questions about political philosophy, justice, liberty
      - Techno-optimism, innovation, scientific breakthroughs, AI progress

      MARK AS "ignored" ONLY for:
      - Personal questions unrelated to politics (weather, recipes, etc.)
      - Pure tech support or product questions
      - Greetings with no political substance

      Use "ideas" channel for political philosophy or content that doesn't fit other channels.

      Return JSON array in same order as input:
      [{"index": 1, "channel": "housing", "confidence": "high", "reasoning": "..."}, ...]
    PROMPT
  end

  def classify_batch(batch)
    messages_text = batch.each_with_index.map do |message, i|
      "[#{i + 1}] #{message.content.truncate(500)}"
    end.join("\n\n")

    response = @llm.chat(
      system: system_prompt,
      messages: [{
        role: :user,
        content: "Classify these #{batch.size} chat messages:\n\n#{messages_text}\n\nReturn JSON: [{\"index\": 1, \"channel\": \"housing\", \"confidence\": \"high\", \"reasoning\": \"...\"}, ...]"
      }]
    )

    parse_results(response, batch.size)
  rescue => e
    Sentry.capture_exception(e, level: :warning, extra: { batch_size: batch.size }) if defined?(Sentry)
    log "  ERROR: #{e.message}"
    Array.new(batch.size) { { channel_name: nil, confidence: "low", reasoning: e.message.to_s.truncate(100) } }
  end

  def classify_messages(messages)
    batch_size = 15
    stats = { total: messages.size, classified: 0 }

    messages.each_slice(batch_size) do |batch|
      results = classify_batch(batch)

      batch.each_with_index do |message, i|
        result = results[i] || { channel_name: nil, confidence: "low", reasoning: "Parse error" }
        channel = resolve_channel(result[:channel_name])

        message.update!(
          channel_id: channel&.id,
          classified_at: Time.current
        )
        stats[:classified] += 1
      end
    end

    stats
  end

  def log(msg)
    puts msg if @verbose
    $stdout.flush if @verbose
  end
end
