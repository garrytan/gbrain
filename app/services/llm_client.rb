class LlmClient
  def initialize(adapter: AnthropicAdapter.new)
    @adapter = adapter
  end

  def chat(messages:, system: nil, tools: nil, tool_choice: nil, max_tokens: nil, stream: false, &block)
    @adapter.chat(
      messages: messages,
      system: system,
      tools: tools,
      tool_choice: tool_choice,
      max_tokens: max_tokens,
      stream: stream,
      &block
    )
  end

  def self.default
    @default ||= new
  end
end
