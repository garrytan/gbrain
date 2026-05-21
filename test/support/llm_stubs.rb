# LlmStubs — factory-style mocks for AnthropicAdapter and LlmClient.
#
# Replaces `AnthropicAdapter.any_instance.stubs(:chat)` (racy under parallel
# workers; vacuously satisfies .expects.never) with per-test factory mocks.
#
# Test classes that have been migrated declare `uses_factory_llm_stubs!` so
# the global setup-block stub is skipped for that class. That way each
# migrated file proves it covers all adapter construction paths instead of
# silently relying on the global safety net.
#
# Three helpers:
#   - stub_anthropic_adapter        — stubs ONLY AnthropicAdapter.new
#   - stub_anthropic_adapter_per_model — per-model dispatch via .new(model: X)
#   - stub_llm_client(target:)      — stubs LlmClient.default / .new / both
#
# Does NOT stub .for_user / .for_channel / .for_tier — each of those has
# model-selection logic that a single shared mock would silently collapse.
# Tests exercising those factories must stub them explicitly per-test.
module LlmStubs
  DEFAULT_CHAT_RESPONSE = { content: "Stubbed LLM response", tool_use: nil }.freeze

  # Build a Mocha mock that walks like an AnthropicAdapter instance.
  # stub_everything base: production code can call un-enumerated methods
  # without raising "unexpected invocation". :chat / :model / :count_tokens
  # are pre-stubbed so common assertions work.
  def build_anthropic_adapter_mock(response = nil, model: AnthropicAdapter::MODEL_SONNET, name: "AnthropicAdapter")
    response ||= DEFAULT_CHAT_RESPONSE
    fake = stub_everything("#{name}[#{model}]")
    fake.stubs(:chat).returns(response)
    fake.stubs(:model).returns(model)
    fake.stubs(:count_tokens).returns(stub_everything(input_tokens: 100, output_tokens: 0))
    fake
  end

  # Simple helper. Stubs `AnthropicAdapter.any_instance.stubs(:chat).returns(X)`
  # per-test (NOT globally — Mocha resets between tests, so this is not the
  # racy pattern the migration is moving away from).
  #
  # Does NOT stub `.new`. Tests that need per-model dispatch or want to
  # introspect a specific mock should use stub_anthropic_adapter_per_model.
  # This keeps `.in_sequence` / `.with` / `.then` chains on
  # `AnthropicAdapter.any_instance.stubs(:chat)` working as expected
  # alongside the simple helper.
  #
  # Returns a fake mock for callers that want to chain `fake.expects(:chat).never`
  # or layer additional expectations. The fake's `:chat` returns the same
  # response as the any_instance stub.
  #
  # with_kwargs: pin which .new() invocation matches (e.g. for tests that
  # protect max_request_timeout: plumbing). Activates the .new stub.
  def stub_anthropic_adapter(response = nil, model: AnthropicAdapter::MODEL_SONNET, with_kwargs: nil)
    return if ENV["PROMPT_EVAL"]
    response ||= DEFAULT_CHAT_RESPONSE
    fake = build_anthropic_adapter_mock(response, model: model)
    AnthropicAdapter.any_instance.stubs(:chat).returns(response)
    if with_kwargs
      AnthropicAdapter.stubs(:new).with(has_entries(with_kwargs)).returns(fake)
    end
    fake
  end

  # Per-model dispatch. Hash from model constant to response hash.
  # Returns a Hash of {model_constant => mock}.
  #
  # Example:
  #   mocks = stub_anthropic_adapter_per_model(
  #     AnthropicAdapter::MODEL_OPUS   => { content: "long-form" },
  #     AnthropicAdapter::MODEL_SONNET => { content: "short" },
  #   )
  #   mocks[AnthropicAdapter::MODEL_OPUS].expects(:chat).once
  def stub_anthropic_adapter_per_model(responses_by_model)
    return {} if ENV["PROMPT_EVAL"]
    mocks = {}
    responses_by_model.each do |model, response|
      fake = build_anthropic_adapter_mock(response, model: model)
      mocks[model] = fake
      AnthropicAdapter.stubs(:new).with(has_entry(model: model)).returns(fake)
    end
    mocks
  end

  # LlmClient is a thin wrapper around an adapter. .default is memoized via
  # @default ||= new, so a test that calls .default before stubbing gets a
  # stale singleton. The :default target resets the memo before stubbing.
  #
  # Also calls LlmClient.any_instance.stubs(:chat).returns(response) so
  # pre-existing real LlmClient instances (constructed in setup blocks) also
  # pick up the stubbed behavior. Per-test, not racy.
  #
  # target:
  #   :default — stub LlmClient.default + any_instance:chat
  #   :new     — stub LlmClient.new + any_instance:chat
  #   :both    — stub default, new, and any_instance:chat (default)
  def stub_llm_client(response = nil, target: :both)
    return if ENV["PROMPT_EVAL"]
    response ||= DEFAULT_CHAT_RESPONSE
    fake = stub_everything("LlmClient")
    fake.stubs(:chat).returns(response)
    LlmClient.any_instance.stubs(:chat).returns(response)
    if target == :default || target == :both
      LlmClient.remove_instance_variable(:@default) if LlmClient.instance_variable_defined?(:@default)
      LlmClient.stubs(:default).returns(fake)
    end
    if target == :new || target == :both
      LlmClient.stubs(:new).returns(fake)
    end
    fake
  end

  module ClassMethods
    # Per-file proof-of-migration opt-out. Migrated test classes declare this
    # so the global setup-block stub is skipped for that class. If a migrated
    # file is missing a factory path, the test fails immediately instead of
    # silently passing because the global caught it.
    def uses_factory_llm_stubs!
      self._skip_global_llm_stubs = true
    end

    # Real-adapter test classes. Same flag — the global stub is skipped.
    # Difference: these tests don't call stub_anthropic_adapter; they
    # exercise the real class against the SDK-level safety net.
    def uses_real_llm_adapter!
      self._skip_global_llm_stubs = true
    end
  end
end
