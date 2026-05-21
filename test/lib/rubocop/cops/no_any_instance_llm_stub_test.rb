require "test_helper"
require "rubocop"
require "rubocop/cop/garrys_list/no_any_instance_llm_stub"

class NoAnyInstanceLlmStubTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  def cop_offenses(source)
    cop = RuboCop::Cop::GarrysList::NoAnyInstanceLlmStub.new
    processed = RuboCop::ProcessedSource.new(source, RUBY_VERSION.to_f)
    commissioner = RuboCop::Cop::Commissioner.new([cop], [], raise_error: true)
    commissioner.investigate(processed).offenses
  end

  test "flags AnthropicAdapter.any_instance.stubs(:chat)" do
    source = <<~RUBY
      class FakeTest
        def test_one
          AnthropicAdapter.any_instance.stubs(:chat).returns({})
        end
      end
    RUBY
    offenses = cop_offenses(source)
    assert_equal 1, offenses.length
    assert_match(/stub_anthropic_adapter/, offenses.first.message)
  end

  test "flags AnthropicAdapter.any_instance.expects(:chat)" do
    source = <<~RUBY
      class FakeTest
        def test_one
          AnthropicAdapter.any_instance.expects(:chat).never
        end
      end
    RUBY
    offenses = cop_offenses(source)
    assert_equal 1, offenses.length
  end

  test "flags LlmClient.any_instance.stubs(:chat)" do
    source = <<~RUBY
      class FakeTest
        def test_one
          LlmClient.any_instance.stubs(:chat).returns({})
        end
      end
    RUBY
    offenses = cop_offenses(source)
    assert_equal 1, offenses.length
    assert_match(/stub_llm_client/, offenses.first.message)
  end

  test "does NOT flag other any_instance.stubs (e.g. XApiService)" do
    source = <<~RUBY
      class FakeTest
        def test_one
          XApiService.any_instance.stubs(:fetch_tweet).returns(nil)
        end
      end
    RUBY
    assert_equal 0, cop_offenses(source).length
  end

  test "does NOT flag any_instance stubs on non-chat methods" do
    source = <<~RUBY
      class FakeTest
        def test_one
          AnthropicAdapter.any_instance.stubs(:count_tokens).returns(0)
        end
      end
    RUBY
    assert_equal 0, cop_offenses(source).length
  end

  test "does NOT flag files that declare uses_factory_llm_stubs!" do
    source = <<~RUBY
      class FakeTest
        uses_factory_llm_stubs!
        def test_one
          AnthropicAdapter.any_instance.stubs(:chat).returns({})
        end
      end
    RUBY
    assert_equal 0, cop_offenses(source).length
  end

  test "does NOT flag files that declare uses_real_llm_adapter!" do
    source = <<~RUBY
      class FakeTest
        uses_real_llm_adapter!
        def test_one
          AnthropicAdapter.any_instance.stubs(:chat).returns({})
        end
      end
    RUBY
    assert_equal 0, cop_offenses(source).length
  end
end
