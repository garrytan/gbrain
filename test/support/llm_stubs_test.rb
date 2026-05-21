require "test_helper"

# Self-tests for the LlmStubs helper module.
# The helper is test infrastructure that ~110 downstream files depend on;
# a bug here manifests as confusing failures across many files, so it
# carries its own contract tests.
#
# Tests are grouped by helper:
#   - build_anthropic_adapter_mock
#   - stub_anthropic_adapter (+ with_kwargs:)
#   - stub_anthropic_adapter_per_model
#   - stub_llm_client (+ target:)
#   - ClassMethods (uses_factory_llm_stubs!, uses_real_llm_adapter!)
#   - PROMPT_EVAL short-circuit (D4)
class LlmStubsTest < ActiveSupport::TestCase
  # This test class exercises the helpers themselves. It opts out of the
  # global setup stub so we can assert real Mocha dispatch behavior.
  uses_factory_llm_stubs!

  # Mocha resets stubs between tests, but the LlmClient.@default instance
  # variable persists. A prior test that stubbed .default leaves @default
  # pointing at the now-untracked mock. Clear it so each test starts with
  # a clean memo and explicit semantics.
  setup do
    LlmClient.remove_instance_variable(:@default) if LlmClient.instance_variable_defined?(:@default)
  end

  teardown do
    LlmClient.remove_instance_variable(:@default) if LlmClient.instance_variable_defined?(:@default)
  end

  # ---- build_anthropic_adapter_mock --------------------------------------

  test "build_anthropic_adapter_mock returns a mock with default chat response" do
    fake = build_anthropic_adapter_mock
    assert_equal LlmStubs::DEFAULT_CHAT_RESPONSE, fake.chat(messages: [])
  end

  test "build_anthropic_adapter_mock honors a custom response" do
    fake = build_anthropic_adapter_mock({ content: "custom", tool_use: nil })
    assert_equal "custom", fake.chat(messages: [])[:content]
  end

  test "build_anthropic_adapter_mock .model returns the model passed in" do
    fake = build_anthropic_adapter_mock(model: AnthropicAdapter::MODEL_OPUS)
    assert_equal AnthropicAdapter::MODEL_OPUS, fake.model
  end

  test "build_anthropic_adapter_mock is permissive (un-stubbed methods don't raise)" do
    fake = build_anthropic_adapter_mock
    # stub_everything base — calling an arbitrary method returns nil instead of raising
    assert_nothing_raised { fake.some_method_we_didnt_enumerate }
  end

  # ---- stub_anthropic_adapter --------------------------------------------

  test "stub_anthropic_adapter routes AnthropicAdapter.new(...).chat to the response" do
    stub_anthropic_adapter({ content: "from any_instance" })
    # AnthropicAdapter.new returns a real adapter, but .chat is stubbed per-test
    # via any_instance.stubs(:chat).
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    assert_kind_of AnthropicAdapter, adapter
    assert_equal "from any_instance", adapter.chat(messages: [])[:content]
  end

  test "stub_anthropic_adapter preserves real .for_user / .for_channel model selection" do
    # Simple helper doesn't stub .new, so .for_user(member) returns a real
    # adapter constructed with MODEL_OPUS. .chat is intercepted by any_instance
    # stub but .model still reflects production logic.
    stub_anthropic_adapter
    fake_member = Object.new
    def fake_member.member?; true; end
    adapter = AnthropicAdapter.for_user(fake_member)
    assert_kind_of AnthropicAdapter, adapter
    assert_equal AnthropicAdapter::MODEL_OPUS, adapter.model

    # Per-model helper additionally pins .new(model: X) to a per-model mock.
    stub_anthropic_adapter_per_model(
      AnthropicAdapter::MODEL_OPUS => { content: "big" },
      AnthropicAdapter::MODEL_SONNET => { content: "small" }
    )
    opus_adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS)
    assert_equal AnthropicAdapter::MODEL_OPUS, opus_adapter.model
  end

  test "stub_anthropic_adapter does NOT stub .for_tier (bogus tier still raises)" do
    stub_anthropic_adapter
    assert_raises(RuntimeError) { AnthropicAdapter.for_tier("bogus") }
  end

  test "stub_anthropic_adapter with_kwargs: pins .new(...) to the fake mock for the matching invocation" do
    stub_anthropic_adapter({ content: "timeout-protected" },
                           with_kwargs: { max_request_timeout: 30 })
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET, max_request_timeout: 30)
    # With_kwargs activates the .new stub — adapter is the fake mock.
    assert_equal "timeout-protected", adapter.chat(messages: [])[:content]
  end

  # D14 #1: spike test — Mocha .with(has_entry(model:)) MUST match real
  # production kwargs from AnthropicAdapter.new(model: X, max_request_timeout: Y).
  # If this fails, the constructor-expectation migrations in C9 are broken
  # before they begin.
  test "Mocha has_entry(model:) matcher catches kwarg-style .new invocations" do
    fake = build_anthropic_adapter_mock(model: AnthropicAdapter::MODEL_OPUS)
    AnthropicAdapter.stubs(:new).with(has_entry(model: AnthropicAdapter::MODEL_OPUS)).returns(fake)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS, max_request_timeout: 30)
    assert_same fake, adapter
    assert_equal AnthropicAdapter::MODEL_OPUS, adapter.model
  end

  # ---- stub_anthropic_adapter_per_model ----------------------------------

  test "stub_anthropic_adapter_per_model dispatches by model kwarg" do
    mocks = stub_anthropic_adapter_per_model(
      AnthropicAdapter::MODEL_OPUS => { content: "big" },
      AnthropicAdapter::MODEL_SONNET => { content: "small" }
    )
    opus_adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS)
    sonnet_adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    assert_equal "big", opus_adapter.chat(messages: [])[:content]
    assert_equal "small", sonnet_adapter.chat(messages: [])[:content]
    assert_same mocks[AnthropicAdapter::MODEL_OPUS], opus_adapter
    assert_same mocks[AnthropicAdapter::MODEL_SONNET], sonnet_adapter
  end

  test "stub_anthropic_adapter_per_model mocks have correct .model identity" do
    mocks = stub_anthropic_adapter_per_model(
      AnthropicAdapter::MODEL_OPUS => { content: "x" },
      AnthropicAdapter::MODEL_HAIKU => { content: "y" }
    )
    assert_equal AnthropicAdapter::MODEL_OPUS, mocks[AnthropicAdapter::MODEL_OPUS].model
    assert_equal AnthropicAdapter::MODEL_HAIKU, mocks[AnthropicAdapter::MODEL_HAIKU].model
  end

  # ---- stub_llm_client ---------------------------------------------------

  test "stub_llm_client target: :both stubs .default and .new" do
    fake = stub_llm_client({ content: "from llm_client" })
    assert_same fake, LlmClient.default
    assert_same fake, LlmClient.new
    assert_equal "from llm_client", LlmClient.default.chat(messages: [])[:content]
  end

  test "stub_llm_client target: :default only stubs .default (not .new)" do
    fake = stub_llm_client({ content: "default-only" }, target: :default)
    assert_same fake, LlmClient.default
    # .new should be real (returns a real LlmClient instance)
    refute_same fake, LlmClient.new
  end

  test "stub_llm_client target: :new stubs .new; .default delegates through .new" do
    fake = stub_llm_client({ content: "new-only" }, target: :new)
    assert_same fake, LlmClient.new
    # LlmClient.default = (@default ||= new). With .new stubbed and @default
    # cold, .default delegates through stubbed .new and ALSO returns the fake.
    # This is correct behavior — but it means target: :new + cold memo is
    # functionally equivalent to target: :both for the first .default call.
    # Tests that need .default to return a real instance while .new returns
    # a fake must warm @default before calling stub_llm_client(target: :new).
    assert_same fake, LlmClient.default
  end

  # Regression test for LlmClient.@default memoization (D12).
  # If a test calls .default BEFORE the helper, @default is memoized to a
  # real instance; without the remove_instance_variable inside the helper,
  # the stub never takes effect.
  test "stub_llm_client target: :default works even after .default was already called" do
    # Warm the memo with a real instance first
    real_first = LlmClient.default
    assert_kind_of LlmClient, real_first
    # Now stub — memo must be cleared
    fake = stub_llm_client({ content: "after-memo" }, target: :default)
    assert_same fake, LlmClient.default
    assert_equal "after-memo", LlmClient.default.chat(messages: [])[:content]
  end

  # ---- PROMPT_EVAL short-circuit (D4) ------------------------------------

  test "stub_anthropic_adapter is a no-op when PROMPT_EVAL is set" do
    ENV["PROMPT_EVAL"] = "1"
    begin
      result = stub_anthropic_adapter({ content: "should not apply" })
      assert_nil result, "helper must return nil under PROMPT_EVAL"
      # .new must NOT have been stubbed — calling it returns a real instance
      # (or raises, depending on env). We just verify it isn't the fake.
      # A real AnthropicAdapter responds to .model with a String; our fake
      # returns a String too but assert_kind_of catches the type.
      adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
      assert_kind_of AnthropicAdapter, adapter
    ensure
      ENV.delete("PROMPT_EVAL")
    end
  end

  test "stub_anthropic_adapter_per_model returns empty hash under PROMPT_EVAL" do
    ENV["PROMPT_EVAL"] = "1"
    begin
      mocks = stub_anthropic_adapter_per_model(
        AnthropicAdapter::MODEL_OPUS => { content: "x" }
      )
      assert_equal({}, mocks)
    ensure
      ENV.delete("PROMPT_EVAL")
    end
  end

  test "stub_llm_client is a no-op when PROMPT_EVAL is set" do
    ENV["PROMPT_EVAL"] = "1"
    begin
      result = stub_llm_client({ content: "ignored" })
      assert_nil result
    ensure
      ENV.delete("PROMPT_EVAL")
    end
  end

  # ---- ClassMethods ------------------------------------------------------

  test "uses_factory_llm_stubs! sets the class flag to true" do
    klass = Class.new(ActiveSupport::TestCase)
    refute klass._skip_global_llm_stubs
    klass.uses_factory_llm_stubs!
    assert klass._skip_global_llm_stubs
  end

  test "uses_real_llm_adapter! sets the class flag to true (same flag)" do
    klass = Class.new(ActiveSupport::TestCase)
    refute klass._skip_global_llm_stubs
    klass.uses_real_llm_adapter!
    assert klass._skip_global_llm_stubs
  end
end

# Regression test (mandatory per the eng-review REGRESSION RULE): proves
# the SDK-level safety net still fires when a uses_factory_llm_stubs! /
# uses_real_llm_adapter! test forgets to install per-test stubs. Without
# this defense, a leaked Anthropic call would open a real socket and
# CLIENT_HARD_TIMEOUT (600s) would wedge the parallel worker.
#
# The safety net stubs Anthropic::Resources::Messages.any_instance.create
# to raise. So any reachable call into the Anthropic SDK must hit a
# RuntimeError immediately, regardless of what the test class did or
# didn't stub at the AnthropicAdapter layer.
class SdkSafetyNetRegressionTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  test "real Anthropic SDK call without a stub raises immediately (does not leak socket)" do
    # No call to stub_anthropic_adapter — so the helper's any_instance
    # override is NOT in place. A real AnthropicAdapter#chat would reach
    # into the Anthropic::Client wrapper, which hits the SDK-level safety
    # net stub at test_helper.rb installing a raise on
    # Anthropic::Resources::Messages.any_instance.create.
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    err = assert_raises(RuntimeError) do
      adapter.chat(messages: [{ role: "user", content: "leak test" }])
    end
    assert_match(/Real Anthropic API call leaked/, err.message)
  end
end
