class LlmClient
  def initialize(adapter: AnthropicAdapter.new)
    @adapter = adapter
  end

  def chat(messages:, system: nil, tools: nil, tool_choice: nil, max_tokens: nil, max_retries: nil, thinking: nil, output_config: nil, stream: false, &block)
    @adapter.chat(
      messages: messages,
      system: system,
      tools: tools,
      tool_choice: tool_choice,
      max_tokens: max_tokens,
      max_retries: max_retries,
      thinking: thinking,
      output_config: output_config,
      stream: stream,
      &block
    )
  end

  def self.default
    @default ||= new
  end
end
