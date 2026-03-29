# frozen_string_literal: true

# EvalCostTracker — thread-safe token accumulator for eval cost reporting.
#
# Each judge's call_judge method calls EvalCostTracker.record after every API call.
# At the end of an eval run, print_summary and write_html produce the cost dashboard.
#
# Uses AnthropicAdapter::PRICING as single source of truth for per-model costs.
#
#   EvalCostTracker.record("claude-sonnet-4-6", 3000, 500)
#   EvalCostTracker.print_summary
#   EvalCostTracker.write_html  # → /tmp/eval_cost_dashboard.html
#
module EvalCostTracker
  @mutex = Mutex.new
  @records = []
  # Captured at load time (before forks) — used to distinguish parent from workers.
  @parent_pid = Process.pid

  module_function

  PARTIALS_DIR = File.join(Dir.tmpdir, ".eval_cost_partials")

  def parent_process?
    Process.pid == @parent_pid
  end

  def record(model, input_tokens, output_tokens)
    return unless input_tokens && output_tokens
    @mutex.synchronize do
      @records << { model: model, input: input_tokens.to_i, output: output_tokens.to_i }
    end
  end

  def reset!
    @mutex.synchronize { @records = [] }
    @last_reported_cost = 0.0
  end

  # Returns the cost of records accumulated since the last call to case_cost.
  # Used by worker-side progress logging to show per-case cost.
  # Does not reset records — they're still needed for flush_to_partial! and summary.
  def case_cost
    total = @mutex.synchronize do
      @records.sum { |r| AnthropicAdapter.cost_estimate(r[:model], r[:input], r[:output]).to_f }
    end
    cost = total - (@last_reported_cost || 0.0)
    @last_reported_cost = total
    cost
  end

  # Write this process's records to a partial JSON file.
  # Called from Minitest.after_run in each forked worker.
  def flush_to_partial!
    records = @mutex.synchronize { @records.dup }
    return if records.empty?

    FileUtils.mkdir_p(PARTIALS_DIR)
    path = File.join(PARTIALS_DIR, "cost_#{Process.pid}.json")
    File.write(path, JSON.generate(records))
  end

  # Load all partial files into @records (called by parent after workers exit).
  def load_partials!
    return unless Dir.exist?(PARTIALS_DIR)

    Dir.glob(File.join(PARTIALS_DIR, "cost_*.json")).each do |f|
      records = JSON.parse(File.read(f), symbolize_names: true)
      @mutex.synchronize { @records.concat(records) }
    rescue JSON::ParserError
      # skip corrupt partials
    end
  end

  def clear_partials!
    FileUtils.rm_rf(PARTIALS_DIR)
  end

  # Aggregate records by model. Returns:
  #   { by_model: { "claude-sonnet-4-6" => { calls:, input:, output:, cost: } }, total_cost: }
  def summary
    by_model = Hash.new { |h, k| h[k] = { calls: 0, input: 0, output: 0, cost: 0.0 } }

    @mutex.synchronize { @records.dup }.each do |r|
      entry = by_model[r[:model]]
      entry[:calls] += 1
      entry[:input] += r[:input]
      entry[:output] += r[:output]
      entry[:cost] += AnthropicAdapter.cost_estimate(r[:model], r[:input], r[:output]).to_f
    end

    total = by_model.values.sum { |v| v[:cost] }
    { by_model: by_model, total_cost: total }
  end

  def print_summary
    s = summary
    return if s[:by_model].empty?

    tier = defined?(EvalJudgeTier) ? EvalJudgeTier.tier_label : "unknown"

    puts ""
    puts "┌─────────────────────────────────────────────────────────────┐"
    puts "│  EVAL COST DASHBOARD (#{tier} tier)#{" " * [0, 36 - tier.length].max}│"
    puts "├──────────────────┬───────┬──────────┬──────────┬────────────┤"
    puts "│ Model            │ Calls │ Input    │ Output   │ Est. Cost  │"
    puts "├──────────────────┼───────┼──────────┼──────────┼────────────┤"

    s[:by_model].each do |model, data|
      short = model.to_s.gsub("claude-", "").truncate(16, omission: "")
      puts "│ %-16s │ %5d │ %8s │ %8s │ $%-9s │" % [
        short, data[:calls],
        number_with_commas(data[:input]),
        number_with_commas(data[:output]),
        "%.4f" % data[:cost]
      ]
    end

    puts "├──────────────────┼───────┼──────────┼──────────┼────────────┤"
    total_input = s[:by_model].values.sum { |d| d[:input] }
    total_output = s[:by_model].values.sum { |d| d[:output] }
    total_calls = s[:by_model].values.sum { |d| d[:calls] }
    puts "│ TOTAL            │ %5d │ %8s │ %8s │ $%-9s │" % [
      total_calls,
      number_with_commas(total_input),
      number_with_commas(total_output),
      "%.4f" % s[:total_cost]
    ]

    # Tier comparison
    full_cost = estimate_at_tier(total_input, total_output, total_calls, "full")
    fast_cost = estimate_at_tier(total_input, total_output, total_calls, "fast")

    puts "├──────────────────┴───────┴──────────┴──────────┴────────────┤"
    if tier != "full"
      savings_pct = full_cost > 0 ? ((1 - s[:total_cost] / full_cost) * 100).round(0) : 0
      puts "│ At full tier: ~$#{"%.4f" % full_cost}  │  Savings: $#{"%.4f" % (full_cost - s[:total_cost])} (#{savings_pct}%)#{" " * [0, 6 - savings_pct.to_s.length].max}│"
    end
    if tier != "fast"
      would_save_pct = s[:total_cost] > 0 ? ((1 - fast_cost / s[:total_cost]) * 100).round(0) : 0
      puts "│ At fast tier: ~$#{"%.4f" % fast_cost}  │  Would save: $#{"%.4f" % (s[:total_cost] - fast_cost)} (#{would_save_pct}%)#{" " * [0, 3 - would_save_pct.to_s.length].max}│"
    end
    puts "└─────────────────────────────────────────────────────────────┘"
    puts ""
  end

  def write_html(path = "/tmp/eval_cost_dashboard.html")
    s = summary
    return if s[:by_model].empty?

    tier = defined?(EvalJudgeTier) ? EvalJudgeTier.tier_label : "unknown"
    max_cost = s[:by_model].values.map { |d| d[:cost] }.max
    max_cost = 0.01 if max_cost == 0

    rows = s[:by_model].map do |model, data|
      bar_width = (data[:cost] / max_cost * 100).round
      <<~ROW
        <tr>
          <td>#{model}</td>
          <td>#{data[:calls]}</td>
          <td>#{number_with_commas(data[:input])}</td>
          <td>#{number_with_commas(data[:output])}</td>
          <td>$#{"%.4f" % data[:cost]}</td>
          <td><div style="background:#3b82f6;height:20px;width:#{bar_width}%;border-radius:3px"></div></td>
        </tr>
      ROW
    end.join

    total_input = s[:by_model].values.sum { |d| d[:input] }
    total_output = s[:by_model].values.sum { |d| d[:output] }
    total_calls = s[:by_model].values.sum { |d| d[:calls] }

    html = <<~HTML
      <!DOCTYPE html>
      <html>
      <head>
        <title>Eval Cost Dashboard</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 800px; margin: 40px auto; padding: 0 20px; background: #f8fafc; color: #1e293b; }
          h1 { font-size: 1.5rem; margin-bottom: 4px; }
          .tier { color: #64748b; font-size: 0.9rem; margin-bottom: 20px; }
          table { width: 100%; border-collapse: collapse; background: white; border-radius: 8px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
          th, td { padding: 10px 14px; text-align: left; border-bottom: 1px solid #e2e8f0; }
          th { background: #f1f5f9; font-weight: 600; font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.05em; color: #475569; }
          td { font-size: 0.9rem; font-variant-numeric: tabular-nums; }
          tr:last-child td { border-bottom: none; }
          .total { font-weight: 700; background: #f8fafc; }
          .comparison { margin-top: 20px; padding: 16px; background: white; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
          .comparison h2 { font-size: 1rem; margin: 0 0 12px; }
          .comparison p { margin: 4px 0; font-size: 0.9rem; }
        </style>
      </head>
      <body>
        <h1>Eval Cost Dashboard</h1>
        <p class="tier">Tier: #{tier} &middot; #{Time.now.strftime("%Y-%m-%d %H:%M")}</p>
        <table>
          <thead>
            <tr><th>Model</th><th>Calls</th><th>Input Tokens</th><th>Output Tokens</th><th>Est. Cost</th><th>Cost Bar</th></tr>
          </thead>
          <tbody>
            #{rows}
            <tr class="total">
              <td>TOTAL</td>
              <td>#{total_calls}</td>
              <td>#{number_with_commas(total_input)}</td>
              <td>#{number_with_commas(total_output)}</td>
              <td>$#{"%.4f" % s[:total_cost]}</td>
              <td></td>
            </tr>
          </tbody>
        </table>
        <div class="comparison">
          <h2>Tier Comparison</h2>
          <p><strong>Full tier:</strong> ~$#{"%.4f" % estimate_at_tier(total_input, total_output, total_calls, "full")}</p>
          <p><strong>Standard tier:</strong> ~$#{"%.4f" % estimate_at_tier(total_input, total_output, total_calls, "standard")}</p>
          <p><strong>Fast tier:</strong> ~$#{"%.4f" % estimate_at_tier(total_input, total_output, total_calls, "fast")}</p>
        </div>
      </body>
      </html>
    HTML

    File.write(path, html)
    puts "Cost dashboard written to #{path}"
  end

  # ─── Helpers ────────────────────────────────────────────

  def number_with_commas(n)
    n.to_s.reverse.gsub(/(\d{3})(?=\d)/, '\\1,').reverse
  end

  # Rough estimate of what the same token volume would cost at a different tier.
  # Uses the tier's model pricing applied to total input/output tokens.
  def estimate_at_tier(total_input, total_output, _total_calls, tier)
    model = AnthropicAdapter::TIERS[tier]
    return 0.0 unless model
    AnthropicAdapter.cost_estimate(model, total_input, total_output).to_f
  end

  private_class_method :number_with_commas, :estimate_at_tier
end

# Auto-register cost dashboard output at process exit.
# With parallelize(workers: N), each forked worker has its own @records.
# Workers flush to partial JSON files; parent merges them before printing.
#
# Uses at_exit instead of Minitest.after_run because this file loads before
# Minitest is defined (judges require it via require_relative).
if ENV["PROMPT_EVAL"] == "1"
  at_exit do
    # Every process (worker or parent) flushes its own records
    EvalCostTracker.flush_to_partial!

    # Only the parent aggregates and prints. @parent_pid was captured at
    # load time (before forks), so workers always have a different PID.
    if EvalCostTracker.parent_process?
      # Parent exits last (after reaping workers), so all partials exist.
      EvalCostTracker.load_partials!
      EvalCostTracker.print_summary
      EvalCostTracker.write_html
      EvalCostTracker.clear_partials!
    end
  end
end
