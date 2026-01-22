class LlmClient
  def initialize(adapter: AnthropicAdapter.new)
    @adapter = adapter
  end

  def chat(messages:, system: nil, tools: nil, stream: false, &block)
    @adapter.chat(
      messages: messages,
      system: system,
      tools: tools,
      stream: stream,
      &block
    )
  end

  def self.default
    @default ||= new
  end
end
