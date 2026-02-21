# frozen_string_literal: true

namespace :applicants do
  # ============================================================
  # applicants:rescore - Re-score all applicant screenings
  #
  # Re-runs ApplicantAffinityScorer for all screenings with existing
  # scores. Logs before→after score for each applicant, shows
  # distribution histogram at end.
  #
  # Usage:
  #   bin/rails applicants:rescore
  #   sequential=true bin/rails applicants:rescore   # verbose, one at a time
  #
  # Kill file: touch tmp/.kill.rescore
  # ============================================================
  desc "Re-score all applicant screenings with updated prompt"
  task rescore: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log/applicants_rescore.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S.%L")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name; "rescore"; end

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ APPLICANT RESCORE"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.rescore"
      log.call "═" * 60

      screenings = ApplicantScreening.where.not(affinity_score: nil).includes(:user).order(:id)
      total = screenings.count
      log.call "  #{total} screenings to re-score"
      log.call ""

      if total == 0
        log.call "  Nothing to do."
        next
      end

      sequential = ENV["sequential"] == "true"
      processed = 0
      errors = 0
      results = []

      log.call "▶ Re-scoring"
      log.call "─" * 60

      screenings.find_each do |screening|
        break if should_stop?
        processed += 1

        old_score = screening.affinity_score
        user_name = screening.user&.name&.truncate(30) || "Unknown"

        begin
          scorer = ApplicantAffinityScorer.new(screening)
          result = scorer.score

          new_score = result[:affinity_score]
          delta = new_score - old_score
          delta_str = delta >= 0 ? "+#{delta}" : delta.to_s

          screening.update!(
            affinity_score: new_score,
            affinity_reasoning: result[:reasoning],
            flags: result[:flags],
            admin_summary: result[:admin_summary]
          )

          results << { id: screening.id, old: old_score, new: new_score, delta: delta }

          # Log first 10, every 25th, and last
          if processed <= 10 || processed % 25 == 0 || processed == total
            elapsed = Time.current - task_start
            rate = processed > 0 ? (elapsed / processed) : 0
            remaining = (total - processed) * rate
            eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
            pct = ((processed.to_f / total) * 100).round(1)
            log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} [Screening:#{screening.id}] #{user_name}: #{old_score} → #{new_score} (#{delta_str})"
          end

          if sequential
            log.call "    Reasoning: #{result[:reasoning]}"
            log.call "    Summary: #{result[:admin_summary]}"
            log.call "    Flags: #{result[:flags]&.map { |f| f[:category] || f['category'] }&.join(', ')}"
          end
        rescue => e
          errors += 1
          log.call "  ✗ [#{processed}/#{total}] [Screening:#{screening.id}] #{user_name}: ERROR #{e.class}: #{e.message}"
          log.call e.backtrace.first(3).map { |l| "      #{l}" }.join("\n")
        end
      end

      if should_stop?
        report_shutdown(processed: processed, remaining: total - processed, log_method: log)
      end

      duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ RESCORE COMPLETE (#{duration}s)"
      log.call "  Processed: #{processed}/#{total}, Errors: #{errors}"
      log.call ""

      # Score distribution histogram
      if results.any?
        log.call "▶ Score Distribution (new scores)"
        log.call "─" * 60

        buckets = {
          "-100 to -61" => results.count { |r| r[:new] <= -61 },
          " -60 to -31" => results.count { |r| r[:new].between?(-60, -31) },
          " -30 to  -1" => results.count { |r| r[:new].between?(-30, -1) },
          "   0 to  14" => results.count { |r| r[:new].between?(0, 14) },
          "  15 to  29" => results.count { |r| r[:new].between?(15, 29) },
          "  30 to  44" => results.count { |r| r[:new].between?(30, 44) },
          "  45 to  59" => results.count { |r| r[:new].between?(45, 59) },
          "  60 to  74" => results.count { |r| r[:new].between?(60, 74) },
          "  75 to  89" => results.count { |r| r[:new].between?(75, 89) },
          "  90 to 100" => results.count { |r| r[:new] >= 90 }
        }

        max_count = buckets.values.max
        buckets.each do |range, count|
          bar_len = max_count > 0 ? (count.to_f / max_count * 40).round : 0
          bar = "█" * bar_len
          log.call "  #{range}: #{bar} #{count}"
        end

        log.call ""
        log.call "  Biggest movers (top 10 by absolute delta):"
        results.sort_by { |r| -r[:delta].abs }.first(10).each do |r|
          delta_str = r[:delta] >= 0 ? "+#{r[:delta]}" : r[:delta].to_s
          log.call "    [Screening:#{r[:id]}] #{r[:old]} → #{r[:new]} (#{delta_str})"
        end

        # Check for clustering
        score_counts = results.group_by { |r| r[:new] }.transform_values(&:count)
        most_common = score_counts.max_by { |_, count| count }
        if most_common && most_common[1] > (results.size * 0.3)
          log.call ""
          log.call "  ⚠ WARNING: #{most_common[1]}/#{results.size} (#{((most_common[1].to_f / results.size) * 100).round}%) scored exactly #{most_common[0]}"
          log.call "    Score clustering may still be an issue."
        end
      end

      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
