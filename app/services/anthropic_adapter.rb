class AnthropicAdapter
  MODEL_SONNET = "claude-sonnet-4-6"
  MODEL_OPUS = "claude-opus-4-6"
  MODEL_HAIKU = "claude-haiku-4-5-20251001"
  MAX_TOKENS = 4096
  MAX_RETRIES = 3
  STREAM_MAX_RETRIES = 2  # Lower cap for streaming — retrying a 10+ min request is expensive
  BASE_RETRY_DELAY = 5  # seconds

  # Tier → model mapping (matches Odo VoiceLabRun convention)
  TIERS = {
    "fast"     => MODEL_HAIKU,
    "standard" => MODEL_SONNET,
    "full"     => MODEL_OPUS
  }.freeze

  # Per-model pricing ($ per million tokens) — Anthropic March 2026
  # cache_write: 1.25x input price, cache_read: 0.1x input price
  PRICING = {
    MODEL_OPUS   => { input: 5.0, output: 25.0, cache_write: 6.25, cache_read: 0.5 },
    MODEL_SONNET => { input: 3.0, output: 15.0, cache_write: 3.75, cache_read: 0.3 },
    MODEL_HAIKU  => { input: 1.0, output: 5.0, cache_write: 1.25, cache_read: 0.1 }
  }.freeze

  attr_reader :model

  # Hard ceiling on a single HTTP request, including TLS + send + receive.
  # Set at Anthropic::Client level so the underlying Net::HTTP socket gets
  # read_timeout/write_timeout configured — without this, a wedged TLS socket
  # can hang a worker thread forever (see incident 2026-04-15: weekly digest
  # generation halted at 410/3832 when threads got stuck in ppoll). Per-request
  # overrides still apply via request_options; this is only a ceiling.
  CLIENT_HARD_TIMEOUT = 600  # seconds

  def initialize(model: nil, max_request_timeout: nil)
    @model = model || MODEL_SONNET
    @max_request_timeout = max_request_timeout
    api_key = Rails.application.credentials.anthropic&.fetch(:api_key, nil) || ENV["ANTHROPIC_API_KEY"]
    # max_retries: 0 — we manage retries in single_response/stream_response.
    # The SDK's own retry loop amplifies timeouts (default 2 retries × per-req
    # timeout) and hides transient failures from our metrics.
    @client = Anthropic::Client.new(
      api_key: api_key,
      timeout: CLIENT_HARD_TIMEOUT,
      max_retries: 0
    )
  end

  def self.for_user(user)
    model = user&.member? ? MODEL_OPUS : MODEL_SONNET
    new(model: model)
  end

  # Select model based on channel config from constants.yml.
  # Falls back to MODEL_SONNET if channel not configured.
  def self.for_channel(channel, max_request_timeout: nil)
    model = AppConstants.channel_model(channel) || MODEL_SONNET
    new(model: model, max_request_timeout: max_request_timeout)
  end

  # Create adapter for a named tier (fast/standard/full).
  def self.for_tier(tier)
    model = TIERS[tier.to_s.downcase] || raise("Invalid tier '#{tier}'. Valid: #{TIERS.keys.join(', ')}")
    new(model: model)
  end

  # Resolve tier name to model ID without creating an adapter instance.
  def self.model_for_tier(tier)
    TIERS[tier.to_s.downcase] || raise("Invalid tier '#{tier}'. Valid: #{TIERS.keys.join(', ')}")
  end

  # Estimate cost in dollars for a given model and token counts.
  # Supports prompt caching: cache_creation tokens cost 1.25x input,
  # cache_read tokens cost 0.1x input. Non-cached input tokens use base rate.
  # Returns nil for unknown models.
  def self.cost_estimate(model, input_tokens, output_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0)
    pricing = PRICING[model] || return
    cache_creation_input_tokens ||= 0
    cache_read_input_tokens ||= 0
    # Non-cached input = total input minus cached portions
    non_cached_input = [input_tokens - cache_creation_input_tokens - cache_read_input_tokens, 0].max
    (non_cached_input * pricing[:input] / 1_000_000.0) +
      (cache_creation_input_tokens * pricing[:cache_write] / 1_000_000.0) +
      (cache_read_input_tokens * pricing[:cache_read] / 1_000_000.0) +
      (output_tokens * pricing[:output] / 1_000_000.0)
  end

  def chat(messages:, system: nil, tools: nil, tool_choice: nil, max_tokens: nil, max_retries: nil, thinking: nil, effort: nil, output_config: nil, stream: false, &block)
    params = build_params(messages: messages, system: system, tools: tools, tool_choice: tool_choice, max_tokens: max_tokens, thinking: thinking, effort: effort, output_config: output_config)

    if stream && block_given?
      stream_response(params, &block)
    else
      single_response(params, max_retries: max_retries)
    end
  end

  # Count input tokens for a given set of messages/tools without running inference.
  # Free endpoint — no output tokens charged. Returns the SDK response object
  # (has .input_tokens), or nil on error.
  def count_tokens(messages:, system: nil, tools: nil, thinking: nil)
    params = build_params(messages: messages, system: system, tools: tools, thinking: thinking)
    params.delete(:tool_choice)
    params.delete(:output_config)
    params.delete(:max_tokens)
    @client.messages.count_tokens(**params)
  rescue Anthropic::Errors::APIError => e
    Rails.logger.error("AnthropicAdapter count_tokens error: #{e.message}")
    nil
  end

  private

  def build_params(messages:, system:, tools:, tool_choice: nil, max_tokens: nil, thinking: nil, effort: nil, output_config: nil)
    params = {
      model: @model,
      max_tokens: max_tokens || MAX_TOKENS,
      messages: format_messages(messages)
    }

    # Prompt caching: wrap system prompt in a content block with cache_control.
    # The API caches everything up to and including the last cache_control breakpoint,
    # giving 90% input token cost reduction + faster TTFT on subsequent calls.
    # Gracefully ignored when cached prefix is below minimum threshold (1024 tokens).
    if system.present?
      params[:system] = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
    end
    params[:tools] = format_tools(tools) if tools.present?
    params[:tool_choice] = tool_choice if tool_choice.present?
    params[:thinking] = thinking if thinking.present?
    # output_config takes precedence; effort wraps into output_config if no explicit output_config
    if output_config.present?
      params[:output_config] = output_config
    elsif effort.present?
      params[:output_config] = { effort: effort }
    end

    params
  end

  def format_messages(messages)
    messages.map do |msg|
      formatted = { role: msg[:role].to_s }

      # Handle both string content and array of content blocks
      if msg[:content].is_a?(Array)
        formatted[:content] = msg[:content]
      else
        formatted[:content] = msg[:content].to_s
      end

      formatted
    end
  end

  def format_tools(tools)
    return nil unless tools

    formatted = tools.map do |tool|
      {
        name: tool[:name],
        description: tool[:description],
        input_schema: tool[:input_schema]
      }
    end
    # Prompt caching: add cache_control to the last tool definition.
    # This creates a second cache breakpoint after the system prompt,
    # so system + tools are cached together across tool-loop iterations.
    formatted.last[:cache_control] = { type: "ephemeral" } if formatted.any?
    formatted
  end

  def single_response(params, max_retries: nil)
    start_time = Time.current
    retries = 0
    effective_max_retries = max_retries || MAX_RETRIES

    Rails.logger.debug("AnthropicAdapter request - model: #{params[:model]}, messages: #{params[:messages].length}, has_tools: #{params[:tools].present?}")

    begin
      create_opts = { request_options: { timeout: request_timeout(params) } }
      response = @client.messages.create(**params, **create_opts)
    rescue Anthropic::Errors::APITimeoutError => e
      # Timeout errors are NOT retryable — retrying 3x with backoff turns an 85s
      # timeout into a 375s hang. Fail fast so the job can mark the email failed.
      latency_ms = ((Time.current - start_time) * 1000).round
      Rails.logger.error("AnthropicAdapter timeout after #{latency_ms}ms: #{e.message}")
      track_api_usage(duration_ms: latency_ms, status: "error", error_class: e.class.name)
      raise
    rescue Anthropic::Errors::RateLimitError, Anthropic::Errors::InternalServerError, Anthropic::Errors::APIConnectionError => e
      retries += 1
      if retries <= effective_max_retries
        delay = BASE_RETRY_DELAY * (2 ** (retries - 1))
        delay = [delay, 60].min
        Rails.logger.warn("AnthropicAdapter #{e.class.name.demodulize} - retry #{retries}/#{effective_max_retries} in #{delay}s")
        sleep(delay)
        retry
      else
        latency_ms = ((Time.current - start_time) * 1000).round
        Rails.logger.error("AnthropicAdapter #{e.class.name.demodulize} after #{effective_max_retries} retries: #{e.message}")
        track_api_usage(duration_ms: latency_ms, status: "error", error_class: e.class.name)
        Sentry.capture_exception(e)
        raise
      end
    rescue Anthropic::Errors::APIError => e
      latency_ms = ((Time.current - start_time) * 1000).round
      Rails.logger.error("AnthropicAdapter API error: #{e.class} - #{e.message}")
      track_api_usage(duration_ms: latency_ms, status: "error", error_class: e.class.name)
      Sentry.capture_exception(e)
      raise
    end

    latency_ms = ((Time.current - start_time) * 1000).round
    content = extract_content(response)
    tool_use = extract_tool_use(response)
    content_blocks = extract_raw_blocks(response)
    thinking_blocks = extract_thinking_blocks(response)
    citations = extract_citations(response)

    input_tokens = response.usage&.input_tokens
    output_tokens = response.usage&.output_tokens
    cache_creation = response.usage&.respond_to?(:cache_creation_input_tokens) ? response.usage.cache_creation_input_tokens : nil
    cache_read = response.usage&.respond_to?(:cache_read_input_tokens) ? response.usage.cache_read_input_tokens : nil

    Rails.logger.debug("AnthropicAdapter response - content length: #{content.length}, tool_use: #{tool_use.present?}, thinking_blocks: #{thinking_blocks.length}, citations: #{citations.length}, stop_reason: #{response.stop_reason}, cache_creation: #{cache_creation}, cache_read: #{cache_read}")

    track_api_usage(
      input_tokens: input_tokens, output_tokens: output_tokens,
      cache_creation_input_tokens: cache_creation, cache_read_input_tokens: cache_read,
      duration_ms: latency_ms, status: "success",
      metadata: { stop_reason: response.stop_reason, thinking_enabled: params[:thinking].present? }
    )

    {
      content: content,
      content_blocks: content_blocks,
      tool_use: tool_use,
      thinking_blocks: thinking_blocks,
      citations: citations.presence,
      stop_reason: response.stop_reason,
      metadata: {
        model: response.model,
        input_tokens: input_tokens,
        output_tokens: output_tokens,
        cache_creation_input_tokens: cache_creation,
        cache_read_input_tokens: cache_read,
        latency_ms: latency_ms
      }
    }
  end

  def stream_response(params, &block)
    retries = 0
    timeout = request_timeout(params)
    start_time = Time.current

    begin
      # Reset all state on each attempt (clean slate after transient failure)
      full_content = ""
      tool_uses = []
      thinking_blocks = []
      accumulated_citations = []
      current_block_citations = []
      current_tool_input = ""
      current_tool_id = nil
      current_tool_name = nil
      current_thinking_text = ""
      current_thinking_signature = nil
      in_thinking_block = false
      metadata = { model: @model }

      stream = @client.messages.stream(**params, request_options: { timeout: timeout })
      stream.each do |event|
        case event.type
        when :thinking
          current_thinking_text += event.thinking
          block.call({ type: :thinking, content: event.thinking })
        when :signature
          current_thinking_signature = event.signature
        when :text
          full_content += event.text
          block.call({ type: :text, content: event.text })
        when :citation
          cite_hash = event.citation.respond_to?(:to_h) ? event.citation.to_h.deep_stringify_keys : event.citation
          current_block_citations << cite_hash
          block.call({ type: :citation, citation: cite_hash })
        when :input_json
          current_tool_input += event.partial_json.to_s
          block.call({ type: :tool_input, content: event.partial_json })
        when :content_block_start
          if event.content_block.type == :tool_use
            current_tool_id = event.content_block.id
            current_tool_name = event.content_block.name
            current_tool_input = ""
            block.call({ type: :tool_start, name: event.content_block.name })
          elsif event.content_block.type == :thinking
            in_thinking_block = true
            current_thinking_text = ""
            current_thinking_signature = nil
            block.call({ type: :thinking_start })
          end
        when :content_block_stop
          if current_tool_id.present?
            parsed_input = current_tool_input.present? ? JSON.parse(current_tool_input) : {}
            tool_uses << {
              id: current_tool_id,
              name: current_tool_name,
              input: parsed_input
            }
            current_tool_id = nil
            current_tool_name = nil
            current_tool_input = ""
          elsif in_thinking_block
            # Finalize thinking block with signature for preservation
            if current_thinking_text.present?
              thinking_blocks << {
                type: "thinking",
                thinking: current_thinking_text,
                signature: current_thinking_signature
              }
            end
            in_thinking_block = false
            block.call({ type: :thinking_end })
          else
            # Text block ended — flush accumulated citations for this block
            accumulated_citations.concat(current_block_citations)
            current_block_citations = []
          end
        when :message_stop
          metadata[:stop_reason] = event.message.stop_reason
          metadata[:input_tokens] = event.message.usage&.input_tokens
          metadata[:output_tokens] = event.message.usage&.output_tokens
          metadata[:cache_creation_input_tokens] = event.message.usage&.respond_to?(:cache_creation_input_tokens) ? event.message.usage.cache_creation_input_tokens : nil
          metadata[:cache_read_input_tokens] = event.message.usage&.respond_to?(:cache_read_input_tokens) ? event.message.usage.cache_read_input_tokens : nil
          metadata[:latency_ms] = ((Time.current - start_time) * 1000).round
        end
      end
    rescue Anthropic::Errors::APITimeoutError => e
      latency_ms = ((Time.current - start_time) * 1000).round
      Rails.logger.error("AnthropicAdapter stream timeout after #{latency_ms}ms: #{e.message}")
      track_api_usage(duration_ms: latency_ms, status: "error", error_class: e.class.name)
      raise
    rescue Anthropic::Errors::RateLimitError, Anthropic::Errors::InternalServerError,
           Anthropic::Errors::APIConnectionError => e
      retries += 1
      if retries <= STREAM_MAX_RETRIES
        delay = BASE_RETRY_DELAY * (2 ** (retries - 1))
        delay = [delay, 60].min
        Rails.logger.warn("AnthropicAdapter stream #{e.class.name.demodulize} - retry #{retries}/#{STREAM_MAX_RETRIES} in #{delay}s")
        sleep(delay)
        retry
      else
        latency_ms = ((Time.current - start_time) * 1000).round
        Rails.logger.error("AnthropicAdapter stream #{e.class.name.demodulize} after #{STREAM_MAX_RETRIES} retries: #{e.message}")
        track_api_usage(duration_ms: latency_ms, status: "error", error_class: e.class.name)
        Sentry.capture_exception(e)
        raise
      end
    rescue Anthropic::Errors::APIError => e
      latency_ms = ((Time.current - start_time) * 1000).round
      Rails.logger.error("AnthropicAdapter stream API error: #{e.class} - #{e.message}")
      track_api_usage(duration_ms: latency_ms, status: "error", error_class: e.class.name)
      Sentry.capture_exception(e)
      raise
    end

    track_api_usage(
      input_tokens: metadata[:input_tokens], output_tokens: metadata[:output_tokens],
      cache_creation_input_tokens: metadata[:cache_creation_input_tokens],
      cache_read_input_tokens: metadata[:cache_read_input_tokens],
      duration_ms: metadata[:latency_ms], status: "success",
      metadata: { stop_reason: metadata[:stop_reason], thinking_enabled: params[:thinking].present? }
    )

    {
      content: full_content,
      tool_use: tool_uses.presence,
      thinking_blocks: thinking_blocks,
      citations: accumulated_citations.presence,
      metadata: metadata
    }
  end

  def track_api_usage(input_tokens: nil, output_tokens: nil, cache_creation_input_tokens: nil, cache_read_input_tokens: nil, duration_ms: nil, status: "success", error_class: nil, metadata: {})
    cost_dollars = if input_tokens && output_tokens
      self.class.cost_estimate(@model, input_tokens, output_tokens,
        cache_creation_input_tokens: cache_creation_input_tokens,
        cache_read_input_tokens: cache_read_input_tokens)
    end
    cost_cents = cost_dollars ? (cost_dollars * 100) : nil

    # Include cache token stats in metadata for observability
    if cache_creation_input_tokens.to_i > 0 || cache_read_input_tokens.to_i > 0
      metadata = metadata.merge(
        cache_creation_input_tokens: cache_creation_input_tokens,
        cache_read_input_tokens: cache_read_input_tokens
      )
    end

    ApiUsageLog.track!(
      service: "anthropic",
      operation: "chat",
      model: @model,
      input_tokens: input_tokens,
      output_tokens: output_tokens,
      estimated_cost_cents: cost_cents,
      duration_ms: duration_ms,
      status: status,
      error_class: error_class,
      caller_class: caller_class_name,
      correlation_id: Thread.current[:active_job_id],
      metadata: metadata
    )
  rescue => e
    Rails.logger.warn("AnthropicAdapter track_api_usage failed: #{e.class}: #{e.message}")
  end

  def caller_class_name
    return @caller_class_name if defined?(@caller_class_name)

    # Walk the call stack once and cache — avoids repeated 20-frame allocation
    @caller_class_name = begin
      result = nil
      caller_locations(2, 20)&.each do |loc|
        path = loc.path
        next if path.include?("anthropic_adapter")
        next unless path.include?("app/")
        # Extract class name from path: app/services/foo_service.rb → FooService
        result = File.basename(path, ".rb").camelize
        break
      end
      result
    end
  end

  def request_timeout(params)
    base = if params[:thinking].present?
      1200
    elsif params[:tools].present? && params[:max_tokens].to_i > 8192
      900
    else
      600
    end
    @max_request_timeout ? [base, @max_request_timeout].min : base
  end

  def extract_thinking_blocks(response)
    response.content.select { |c| c.type.to_s == "thinking" || c.type.to_s == "redacted_thinking" }.map do |block|
      if block.type.to_s == "thinking"
        { type: "thinking", thinking: block.thinking, signature: block.signature }
      else
        { type: "redacted_thinking", data: block.data }
      end
    end
  end

  def extract_content(response)
    text_blocks = response.content.select { |c| c.type.to_s == "text" }
    text_blocks.map(&:text).join
  end

  def extract_tool_use(response)
    tool_blocks = response.content.select { |c| c.type.to_s == "tool_use" }
    return nil if tool_blocks.empty?

    tool_blocks.map do |block|
      {
        id: block.id,
        name: block.name,
        input: normalize_input(block.input)
      }
    end
  end

  # Normalize SDK input to a plain Hash with string keys, matching streaming path (JSON.parse).
  def normalize_input(input)
    JSON.parse(input.to_json)
  rescue StandardError
    input.respond_to?(:deep_stringify_keys) ? input.deep_stringify_keys : input
  end

  # Serialize SDK response objects to API-compatible hashes.
  # Preserves thinking blocks for interleaved thinking in agentic loops.
  def extract_raw_blocks(response)
    response.content.map do |block|
      case block.type.to_s
      when "thinking"
        { type: "thinking", thinking: block.thinking, signature: block.signature }
      when "redacted_thinking"
        { type: "redacted_thinking", data: block.data }
      when "text"
        { type: "text", text: block.text }
      when "tool_use"
        { type: "tool_use", id: block.id, name: block.name, input: normalize_input(block.input) }
      end
    end.compact
  end

  # Extract structured citations from text blocks in the API response.
  # Returns flattened array of citation hashes with string keys.
  # Citations are present when document blocks with citations: {enabled: true}
  # were included in tool_result content.
  def extract_citations(response)
    response.content.flat_map do |block|
      next [] unless block.type.to_s == "text"
      cites = if block.respond_to?(:citations) && block.citations.present?
        block.citations
      elsif block.respond_to?(:to_h) && block.to_h["citations"].present?
        block.to_h["citations"]
      else
        []
      end
      Array(cites).map do |c|
        c_hash = c.respond_to?(:to_h) ? c.to_h : c
        c_hash.respond_to?(:deep_stringify_keys) ? c_hash.deep_stringify_keys : c_hash
      end
    end
  end
end
