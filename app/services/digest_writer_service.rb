class DigestWriterService
  include VerboseLogging

  FALLBACK_SUBJECT = "This week on Garry's List"

  def initialize(digest_email)
    @digest_email = digest_email
    @user = digest_email.user
  end

  def generate!
    log "[DigestWriterService:#{@digest_email.id}].generate! - starting for #{@user.name}"

    context = DigestContextBuilder.build(@user, post_catalog)
    if context.nil?
      log "[DigestWriterService:#{@digest_email.id}].generate! - user not eligible, skipping"
      @digest_email.update!(status: "skipped")
      return @digest_email
    end

    prompt = DigestPromptBuilder.new(
      user_context: context[:user_context],
      posts: context[:posts],
      special_instructions: @digest_email.digest_run.special_instructions
    ).build

    # Store user context snapshot
    @digest_email.update!(
      user_context: context[:user_context],
      membership_status: context[:user_context][:membership_status]
    )

    # Call LLM
    result = call_llm(prompt)

    if result[:error]
      handle_error(result[:error], context, prompt)
    else
      store_result(result, prompt)
    end

    @digest_email
  end

  private

  def post_catalog
    run = @digest_email.digest_run
    run.post_catalog || []
  end

  def call_llm(prompt)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    full_prompt = prompt[:system] + "\n\n" + prompt[:user_message]

    response = adapter.chat(
      system: prompt[:system],
      messages: [{ role: "user", content: prompt[:user_message] }],
      tools: [prompt[:tool]],
      tool_choice: { type: "tool", name: "write_digest_email" }
    )

    elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

    parsed = parse_response(response)
    return { error: "Failed to parse LLM response" } unless parsed

    {
      subject: parsed["subject"],
      body: parsed["body"],
      llm_prompt: full_prompt,
      llm_response: response.to_json,
      llm_model: AnthropicAdapter::MODEL_HAIKU,
      input_tokens: extract_tokens(response, "input"),
      output_tokens: extract_tokens(response, "output"),
      llm_duration_ms: elapsed_ms
    }
  rescue StandardError => e
    log "[DigestWriterService:#{@digest_email.id}].generate! - LLM error: #{e.class} #{e.message}"
    { error: "#{e.class}: #{e.message}" }
  end

  def parse_response(response)
    tool_uses = response[:tool_use] || response["tool_use"]
    return nil unless tool_uses&.any?

    tool_use = tool_uses.first
    input = tool_use[:input] || tool_use["input"]
    return nil unless input

    subject = input[:subject] || input["subject"]
    body = input[:body] || input["body"]
    return nil if subject.blank? || body.blank?

    { "subject" => subject, "body" => body }
  end

  def extract_tokens(response, type)
    response.dig(:usage, :"#{type}_tokens") ||
      response.dig("usage", "#{type}_tokens") ||
      response.dig(:usage, "#{type}_tokens")
  end

  def store_result(result, prompt)
    @digest_email.update!(
      status: "generated",
      generated_subject: result[:subject],
      generated_body: result[:body],
      llm_prompt: result[:llm_prompt],
      llm_response: result[:llm_response],
      llm_model: result[:llm_model],
      input_tokens: result[:input_tokens],
      output_tokens: result[:output_tokens],
      llm_duration_ms: result[:llm_duration_ms],
      generated_at: Time.current
    )

    log "[DigestWriterService:#{@digest_email.id}].generate! - success, subject: #{result[:subject]}"
  end

  def handle_error(error, context, prompt)
    log "[DigestWriterService:#{@digest_email.id}].generate! - falling back to static email"

    # Build a simple fallback email
    first_name = context[:user_context][:first_name] || "there"
    posts = context[:posts] || []
    body_lines = ["Hi #{first_name} - here's what's happening this week on Garry's List.\n"]

    posts.first(5).each do |post|
      title = post[:title] || post["title"]
      url = post[:url] || post["url"]
      body_lines << "- [#{title}](#{url})" if title && url
    end

    body_lines << "\n-Garry\nFounder, garryslist.org"

    @digest_email.update!(
      status: "generated",
      generated_subject: FALLBACK_SUBJECT,
      generated_body: body_lines.join("\n"),
      error_message: error.to_s.truncate(500),
      generated_at: Time.current
    )
  end
end
