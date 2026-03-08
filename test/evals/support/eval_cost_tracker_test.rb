require "test_helper"
require_relative "eval_cost_tracker"

class EvalCostTrackerTest < ActiveSupport::TestCase
  setup do
    EvalCostTracker.reset!
  end

  teardown do
    EvalCostTracker.reset!
  end

  test "record and summary aggregates by model" do
    EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, 1000, 200)
    EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, 500, 100)
    EvalCostTracker.record(AnthropicAdapter::MODEL_HAIKU, 2000, 300)

    s = EvalCostTracker.summary
    sonnet = s[:by_model][AnthropicAdapter::MODEL_SONNET]
    haiku = s[:by_model][AnthropicAdapter::MODEL_HAIKU]

    assert_equal 2, sonnet[:calls]
    assert_equal 1500, sonnet[:input]
    assert_equal 300, sonnet[:output]

    assert_equal 1, haiku[:calls]
    assert_equal 2000, haiku[:input]
    assert_equal 300, haiku[:output]
  end

  test "summary calculates costs via AnthropicAdapter pricing" do
    # Sonnet: $3/MTok input, $15/MTok output
    EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, 1_000_000, 100_000)

    s = EvalCostTracker.summary
    cost = s[:by_model][AnthropicAdapter::MODEL_SONNET][:cost]
    assert_in_delta 4.5, cost, 0.001  # $3.00 input + $1.50 output
  end

  test "reset clears all records" do
    EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, 1000, 200)
    EvalCostTracker.reset!

    s = EvalCostTracker.summary
    assert_empty s[:by_model]
    assert_equal 0.0, s[:total_cost]
  end

  test "record ignores nil tokens" do
    EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, nil, 200)
    EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, 1000, nil)

    s = EvalCostTracker.summary
    assert_empty s[:by_model]
  end

  test "thread-safe concurrent recording" do
    threads = 10.times.map do |i|
      Thread.new do
        100.times do
          EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, 100, 50)
        end
      end
    end
    threads.each(&:join)

    s = EvalCostTracker.summary
    assert_equal 1000, s[:by_model][AnthropicAdapter::MODEL_SONNET][:calls]
    assert_equal 100_000, s[:by_model][AnthropicAdapter::MODEL_SONNET][:input]
  end

  test "total_cost sums across models" do
    EvalCostTracker.record(AnthropicAdapter::MODEL_SONNET, 1_000_000, 0)   # $3.00
    EvalCostTracker.record(AnthropicAdapter::MODEL_HAIKU, 1_000_000, 0)    # $1.00

    s = EvalCostTracker.summary
    assert_in_delta 4.0, s[:total_cost], 0.001
  end
end
