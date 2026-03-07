# Applies admin-accepted fact-check corrections to a post body.
# Extracted from Admin::PostsController#apply_fact_check for testability and eval coverage.
#
# Two-phase patching:
#   Phase 1 (SafeTextPatcher): Deterministic exact-match replacement for actionable items.
#   Phase 2 (LlmTextPatcher):  LLM-assisted editing for advisory items and Phase 1 failures.
#
# Safety guards prevent body truncation:
#   - LlmTextPatcher: paragraph size cap (3000 chars), edit shrinkage guard (>50%)
#   - This service: body-level guard reverts ALL LLM patches if body shrinks >20%
#
# Observability via patch_log (JSONB array stored in structured_content["fact_check"]["patch_log"]):
#   - Phase 1 summary: original/patched body lengths, applied/skipped counts
#   - Phase 2 per-item: item_id, body lengths before/after, applied, error, paragraph details
#   - Body truncation abort event if triggered
#
# Usage:
#   result = FactCheckApplyService.new(post, decisions: decisions, user: current_user).apply
#   result.applied_count   # items successfully patched
#   result.skipped_count   # items skipped (with reasons)
#   result.patch_log       # detailed per-phase log
#
class FactCheckApplyService
  Result = Struct.new(:applied_count, :skipped_count, :patch_log, keyword_init: true)

  # Body-level truncation guard: revert all LLM patches if body shrinks more than this.
  BODY_SHRINKAGE_THRESHOLD = 0.8  # 20% max shrinkage
  BODY_MIN_FOR_GUARD = 500        # Skip guard for very short bodies (test fixtures)

  def initialize(post, decisions:, user:)
    @post = post
    @decisions = decisions.dup
    @user = user
    @patch_log = []
  end

  def apply
    @post.with_lock do
      PostVersion.snapshot_fact_check!(@post)

      body = @post.structured_content["body"]
      all_items = @post.structured_content.dig("fact_check", "items") || []

      run_phase1(body, all_items)
      run_phase2(all_items)
      check_body_truncation

      save_results(all_items)

      applied_count = @decisions.count { |_, v| v == "applied" }
      skipped_count = @decisions.count { |_, v| v == "skipped" }
      Result.new(applied_count: applied_count, skipped_count: skipped_count, patch_log: @patch_log)
    end
  end

  private

  def run_phase1(body, all_items)
    accepted_items = all_items
      .select { |item| @decisions[item["id"]] == "accepted" && item["proposed_text"].present? }

    @skip_reasons = {}
    @patch_methods = {}
    patch_to_items = {}

    (accepted_items || []).each do |item|
      item_id = item["id"]

      # broken_link with non-URL proposed_text (advice text) — skip, not eligible for LLM fallback
      if item["category"] == "broken_link" && !item["proposed_text"].start_with?("http")
        @decisions[item_id] = "skipped"
        @skip_reasons[item_id] = "Suggested replacement is not a valid URL"
        @patch_methods[item_id] = "ineligible"
        next
      end

      key = [item["current_text"], item["proposed_text"]]
      patch_to_items[key] ||= []
      patch_to_items[key] << item_id
    end

    patches = patch_to_items.map do |(current_text, proposed_text), item_ids|
      items_for_patch = (accepted_items || []).select { |i| item_ids.include?(i["id"]) }
      replace_all = items_for_patch.any? { |i| i["category"] == "broken_link" }
      { original_text: current_text, patched_text: proposed_text, replace_all: replace_all }
    end

    @phase1_result = SafeTextPatcher.apply_patches(body, patches)

    @patch_log << {
      "phase" => 1,
      "method" => "deterministic",
      "original_body_length" => body.length,
      "patched_body_length" => @phase1_result[:patched_body].length,
      "applied_count" => @phase1_result[:applied_count],
      "skipped_count" => @phase1_result[:skipped_count],
      "timestamp" => Time.current.iso8601
    }

    # Map Phase 1 results back to individual items
    patches.each do |patch|
      key = [patch[:original_text], patch[:patched_text]]
      item_ids = patch_to_items[key] || []
      item_ids.each do |item_id|
        if patch[:applied]
          @decisions[item_id] = "applied"
          @patch_methods[item_id] = "deterministic"
        else
          @decisions[item_id] = "skipped"
          @skip_reasons[item_id] = patch[:skip_reason]
        end
      end
    end
  end

  def run_phase2(all_items)
    llm_candidates = all_items.select do |item|
      item_id = item["id"]
      (@decisions[item_id] == "accepted" && item["type"] == "advisory") ||
        (@decisions[item_id] == "skipped" && @patch_methods[item_id].nil?)
    end

    @llm_body = @phase1_result[:patched_body]

    llm_candidates.each do |item|
      item_id = item["id"]
      Rails.logger.info "[FactCheckApplyService] Phase 2: LLM patch for #{item_id}"

      body_before = @llm_body.length
      result = LlmTextPatcher.apply_llm_patch(@llm_body, item)

      @patch_log << {
        "phase" => 2,
        "item_id" => item_id,
        "method" => "llm",
        "body_length_before" => body_before,
        "body_length_after" => result[:patched_body].length,
        "applied" => result[:applied],
        "error" => result[:error],
        "paragraph_length" => result[:paragraph_length],
        "edited_length" => result[:edited_length],
        "timestamp" => Time.current.iso8601
      }

      if result[:applied]
        @llm_body = result[:patched_body]
        @decisions[item_id] = "applied"
        @skip_reasons.delete(item_id)
        @patch_methods[item_id] = "llm"
      else
        @decisions[item_id] = "skipped"
        @skip_reasons[item_id] = result[:error] || "LLM edit could not be applied"
        @patch_methods[item_id] = "llm_failed"
      end
    end
  end

  def check_body_truncation
    phase1_length = @phase1_result[:patched_body].length
    return unless phase1_length > BODY_MIN_FOR_GUARD
    return unless @llm_body.length < (phase1_length * BODY_SHRINKAGE_THRESHOLD)

    shrinkage_pct = ((1 - @llm_body.length.to_f / phase1_length) * 100).round(1)
    Rails.logger.error "[FactCheckApplyService] BODY TRUNCATION DETECTED: #{phase1_length} → #{@llm_body.length} chars (#{shrinkage_pct}% shrinkage). Reverting ALL LLM patches."

    @patch_log << {
      "phase" => 2,
      "event" => "body_truncation_abort",
      "original_length" => phase1_length,
      "truncated_length" => @llm_body.length,
      "shrinkage_pct" => shrinkage_pct,
      "timestamp" => Time.current.iso8601
    }

    # Revert to Phase 1 result
    @llm_body = @phase1_result[:patched_body]

    # Mark all LLM-applied items as aborted
    @decisions.each do |item_id, decision|
      next unless decision == "applied" && @patch_methods[item_id] == "llm"
      @decisions[item_id] = "skipped"
      @skip_reasons[item_id] = "Aborted: LLM patches caused body truncation"
      @patch_methods[item_id] = "llm_aborted"
    end
  end

  def save_results(all_items)
    @post.structured_content["body"] = @llm_body
    @post.structured_content["fact_check"] ||= {}
    @post.structured_content["fact_check"]["decisions"] = @decisions
    @post.structured_content["fact_check"]["skip_reasons"] = @skip_reasons
    @post.structured_content["fact_check"]["patch_methods"] = @patch_methods
    @post.structured_content["fact_check"]["patch_log"] = @patch_log
    @post.structured_content["fact_check"]["status"] = "reviewed"
    @post.structured_content["fact_check"]["reviewed_at"] = Time.current.iso8601
    @post.structured_content["fact_check"]["reviewed_by_user_id"] = @user.id
    @post.fact_check_reviewed_at = Time.current
    @post.save!
  end
end
