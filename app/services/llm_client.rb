class LlmClient
  def initialize(adapter: AnthropicAdapter.new)
    @adapter = adapter
  end

  def chat(**kwargs, &block)
    @adapter.chat(**kwargs, &block)
  end

  def self.default
    @default ||= new
  end
end
