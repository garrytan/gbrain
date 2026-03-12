# frozen_string_literal: true

# Orchestrates auto-eval on Quick Sample VoiceLabRuns.
# Runs PG Approval + Berkeley Reader persona judges in parallel threads,
# with per-judge error isolation. Writes results to scores["auto_eval"].
class VoiceLabAutoEvaluator
  def initialize(run)
    @run = run
  end

  def evaluate
    return unless should_evaluate?

    # Reload to get latest scores before merging (prevents TOCTOU overwrites)
    @run.reload
    @run.update!(scores: (@run.scores || {}).merge("auto_eval" => { "status" => "running" }))

    title = @run.output_title || ""
    body = @run.output_body || ""

    # Run both judges in parallel threads with per-judge error isolation
    results = {}
    threads = PersonaJudgeService::JUDGES.map do |judge_name, _config|
      Thread.new(judge_name) do |name|
        begin
          PersonaJudgeService.evaluate(name, title: title, body: body)
        rescue StandardError => e
          { score: nil, error: "#{e.class}: #{e.message}" }
        end
      end
    end

    PersonaJudgeService::JUDGES.keys.each_with_index do |judge_name, i|
      results[judge_name.to_s] = threads[i].value
    end

    # Write results to scores["auto_eval"]
    auto_eval = results.dup
    auto_eval["status"] = "completed"
    auto_eval["cost"] = results.values.sum { |r| r[:cost].to_f }.round(4)
    @run.reload
    @run.update!(scores: (@run.scores || {}).merge("auto_eval" => auto_eval))
  rescue StandardError => e
    # If the whole evaluator fails, write failed status
    @run.reload
    @run.update!(scores: (@run.scores || {}).merge(
      "auto_eval" => { "status" => "failed", "error" => "#{e.class}: #{e.message}" }
    ))
    raise
  end

  private

  def should_evaluate?
    return false unless @run.run_type == "sample"
    return false unless @run.status == "completed"
    return false if @run.output_body.blank?
    return false if @run.scores.is_a?(Hash) && @run.scores["auto_eval"].is_a?(Hash) &&
                    @run.scores["auto_eval"]["status"].in?(%w[completed running])
    true
  end
end
