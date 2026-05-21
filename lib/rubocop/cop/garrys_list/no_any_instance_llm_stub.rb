# frozen_string_literal: true

require "rubocop"

module RuboCop
  module Cop
    module GarrysList
      # Flags `AnthropicAdapter.any_instance.{stubs,expects}(:chat)` and
      # `LlmClient.any_instance.{stubs,expects}(:chat)` outside files that
      # opt into the per-test factory model.
      #
      # The migration to per-test factory stubs is documented in PR notes;
      # see test/support/llm_stubs.rb. New tests should use
      # stub_anthropic_adapter / stub_llm_client.
      #
      # Limitation: this cop only catches the literal pattern
      # `AnthropicAdapter.any_instance...` or `LlmClient.any_instance...`.
      # It does NOT catch variable-bound forms (`klass = AnthropicAdapter;
      # klass.any_instance.stubs(:chat)`) — those would need an AST flow
      # analysis that's not justified for a defensive guard.
      #
      # Files that declare `uses_factory_llm_stubs!` or
      # `uses_real_llm_adapter!` are exempt — they've explicitly opted into
      # the new model and any `any_instance` use within them is per-test
      # (not racy) by construction.
      class NoAnyInstanceLlmStub < RuboCop::Cop::Base
        MSG = "Use stub_anthropic_adapter / stub_llm_client (from test/support/llm_stubs.rb) " \
              "instead of `%<klass>s.any_instance.%<method>s(:chat)`. The factory helper handles " \
              "AnthropicAdapter / LlmClient stubbing per-test without the parallel-worker race."

        TARGET_KLASSES = %w[AnthropicAdapter LlmClient].freeze
        TARGET_METHODS = %i[stubs expects].freeze
        CHAT_SYMBOL = :chat

        def_node_matcher :any_instance_chat_stub?, <<~PATTERN
          (send
            (send
              (const _ ${:AnthropicAdapter :LlmClient}) :any_instance)
            ${:stubs :expects}
            (sym :chat))
        PATTERN

        def on_send(node)
          any_instance_chat_stub?(node) do |klass, method|
            return if exempt_file?(processed_source.raw_source)
            add_offense(node, message: format(MSG, klass: klass, method: method))
          end
        end

        private

        def exempt_file?(source)
          source.include?("uses_factory_llm_stubs!") || source.include?("uses_real_llm_adapter!")
        end
      end
    end
  end
end
