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

  # ============================================================
  # applicants:generate_missing_outreach - Backfill stuck v2 applicants
  #
  # Fixes BOTH halves of the v2 onboarding email lifecycle for applicants
  # left stranded by a SolidQueue blip (e.g., 2026-04-11 incident):
  #
  #   PHASE 1 — Outreach step_1 ("the question email")
  #     Finds v2 applied memberships with no outreach_conversation_id and
  #     no existing step_1 UserEmail (excluding `failed`, which we retry,
  #     and excluding `cancelled`, which represents an explicit admin
  #     "do not pursue" decision and is NEVER overridden).
  #     Enqueues OutreachEmailGenerationJob + ApplicantScreeningJob
  #     (when no screening exists, so the prompt has personalization).
  #
  #   PHASE 2 — Welcome email ("the approval email")
  #     Finds v2 applied users whose welcome UserEmail is stuck in
  #     `generating` (job died mid-generation, row never updated).
  #     Re-enqueues WelcomeEmailGenerationJob — its find_or_create_email
  #     reuses the existing `generating` row, so the job picks up where
  #     it left off. No row destruction.
  #     Why this matters: when admin clicks Approve, WelcomeMailJob
  #     gates on status `approved`/`sending` (welcome_mail_job.rb:8). A
  #     stuck `generating` row blocks the approve→send handoff, so
  #     these users couldn't actually be approved even if outreach
  #     was complete.
  #
  # Mirrors the admin batch_generate_outreach + batch_generate_welcome
  # buttons but adds: cancelled-draft preservation, missing-screening
  # replay, per-record failure isolation, MAX_BATCH safety cap covering
  # the union of both phases.
  #
  # Usage:
  #   bin/rails applicants:generate_missing_outreach            # DRY RUN (default)
  #   EXECUTE=1 bin/rails applicants:generate_missing_outreach  # actually enqueue
  #   MAX_BATCH=100 EXECUTE=1 bin/rails ...                     # raise the safety cap
  #   FORCE=1 EXECUTE=1 bin/rails ...                           # bypass the safety cap
  # ============================================================
  desc "Enqueue OutreachEmailGenerationJob + WelcomeEmailGenerationJob for stuck v2 applicants"
  task generate_missing_outreach: :environment do
    log_path = Rails.root.join("log/applicants_generate_missing_outreach.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S.%L")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      execute = ENV["EXECUTE"] == "1"
      force = ENV["FORCE"] == "1"
      max_batch = (ENV["MAX_BATCH"] || "50").to_i

      log.call "═" * 60
      log.call "▶ APPLICANTS:GENERATE_MISSING_OUTREACH"
      log.call "  Log file: #{log_path}"
      log.call(execute ? "  Mode: EXECUTE" : "  Mode: DRY_RUN (set EXECUTE=1 to enqueue)")
      log.call "═" * 60

      v2_applied = Membership.applied
        .where(membership_version: Membership::VERSION_CONVERSATIONAL)
        .includes(:user)
      v2_applied_user_ids = v2_applied.map(&:user_id)

      # ── Phase 1: outreach step_1 cohort ────────────────────────
      memberships = v2_applied.select { |m| m.outreach_conversation_id.nil? }

      user_ids = memberships.map(&:user_id)

      # Already in queue or sent — skip (preserve in-flight or completed work).
      with_active_draft = UserEmail.outreach
        .where(user_id: user_ids, outreach_step: "step_1")
        .where.not(status: %w[failed cancelled])
        .pluck(:user_id)

      # Cancelled = admin explicitly decided not to pursue this outreach.
      # Treat as terminal; never override without operator opt-in.
      with_cancelled = UserEmail.outreach
        .where(user_id: user_ids, outreach_step: "step_1", status: "cancelled")
        .pluck(:user_id)

      excluded = (with_active_draft + with_cancelled).uniq
      outreach_missing = memberships.reject { |m| excluded.include?(m.user_id) }

      # ── Phase 2: stuck welcome cohort ──────────────────────────
      # Welcome emails frozen in `generating` (job died mid-generation).
      # WelcomeMailJob (welcome_mail_job.rb:8) refuses to send anything not
      # in `approved`/`sending`, so a stuck `generating` row blocks the
      # admin Approve action from delivering the welcome email.
      stuck_welcome_user_ids = UserEmail.welcomes
        .where(status: "generating", user_id: v2_applied_user_ids)
        .pluck(:user_id)
        .uniq

      total_jobs = outreach_missing.size + stuck_welcome_user_ids.size

      log.call "  v2 applied memberships: #{v2_applied.size}"
      log.call ""
      log.call "  ▸ Phase 1 — Outreach step_1"
      log.call "    Eligible (no outreach_conversation_id): #{memberships.size}"
      log.call "    Has active draft (skipped): #{with_active_draft.size}"
      log.call "    Has cancelled draft (skipped — admin decision): #{with_cancelled.size}"
      log.call "    Will process: #{outreach_missing.size}"
      log.call ""
      log.call "  ▸ Phase 2 — Welcome stuck-in-generating"
      log.call "    Will re-enqueue: #{stuck_welcome_user_ids.size}"
      log.call ""
      log.call "  Total jobs to enqueue: #{total_jobs}"

      if total_jobs > max_batch && !force
        log.call ""
        log.call "✗ ABORT: total jobs (#{total_jobs}) exceeds MAX_BATCH (#{max_batch})."
        log.call "  Re-run with MAX_BATCH=#{total_jobs} or FORCE=1 to override."
        next
      end

      log.call "─" * 60

      outreach_enqueued = 0
      welcome_enqueued = 0
      errors = 0

      # ── Phase 1 execution ─────────────────────────────────────
      total_outreach = outreach_missing.size
      outreach_missing.each_with_index do |m, idx|
        name = m.user.name.to_s.truncate(40)
        log.call "  [outreach #{idx + 1}/#{total_outreach}] [Membership:#{m.id}] #{name} (applied #{m.applied_at&.strftime('%Y-%m-%d')})"
        next unless execute

        begin
          if m.user.applicant_screening.nil?
            ApplicantScreeningJob.perform_later(m.user_id)
            log.call "      → enqueued ApplicantScreeningJob (no existing screening)"
          end

          OutreachEmailGenerationJob.perform_later(m.user_id, step: "step_1")
          log.call "      → enqueued OutreachEmailGenerationJob (step_1)"

          # Clean up failed step_1 drafts AFTER successful enqueue.
          # Cancelled drafts are preserved (admin decision).
          deleted = m.user.user_emails.outreach
            .where(outreach_step: "step_1", status: "failed")
            .destroy_all.size
          log.call "      → cleaned up #{deleted} failed draft(s)" if deleted > 0

          outreach_enqueued += 1
        rescue => e
          errors += 1
          log.call "      ✗ ERROR: #{e.class}: #{e.message}"
        end
      end

      # ── Phase 2 execution ─────────────────────────────────────
      total_welcome = stuck_welcome_user_ids.size
      stuck_welcome_user_ids.each_with_index do |uid, idx|
        u = User.find_by(id: uid)
        name = u&.name.to_s.truncate(40)
        log.call "  [welcome #{idx + 1}/#{total_welcome}] [User:#{uid}] #{name}"
        next unless execute

        begin
          # WelcomeEmailGenerationJob's find_or_create_email reuses the
          # existing `generating` row — no destroy needed. The job re-runs
          # generation against the same UserEmail.
          WelcomeEmailGenerationJob.perform_later(uid)
          log.call "      → re-enqueued WelcomeEmailGenerationJob"
          welcome_enqueued += 1
        rescue => e
          errors += 1
          log.call "      ✗ ERROR: #{e.class}: #{e.message}"
        end
      end

      log.call "─" * 60
      if execute
        log.call "✓ Outreach enqueued: #{outreach_enqueued}/#{total_outreach}"
        log.call "✓ Welcome  enqueued: #{welcome_enqueued}/#{total_welcome}"
        log.call "  Errors: #{errors}"
      else
        log.call "✓ Dry run complete (would enqueue #{total_outreach} outreach + #{total_welcome} welcome)"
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
