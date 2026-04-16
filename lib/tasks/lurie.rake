# One-off: re-target users missed by an earlier Lurie event email run.
#
# Business logic lives in LurieMissedCohortService — this task is thin
# orchestration per CLAUDE.md.
#
# Usage:
#   bin/rails lurie:send_missed_cohort                              # dry-run
#   bin/rails lurie:send_missed_cohort SOURCE_RUN_ID=4 CONFIRM=1    # creates review-gated run
namespace :lurie do
  desc "Create a review-gated GenericEmailRun for users missed by an earlier run (default SOURCE_RUN_ID=4)"
  task send_missed_cohort: :environment do
    source_id = ENV.fetch("SOURCE_RUN_ID", "4").to_i
    confirm = ENV["CONFIRM"] == "1"

    service = LurieMissedCohortService.new(source_run_id: source_id)

    puts "Source run: ##{service.source_run.id} — #{service.source_run.name}"
    puts "  status=#{service.source_run.status} email_type=#{service.source_run.email_type} event_id=#{service.source_run.event_id.inspect}"
    puts
    puts "Missed cohort size: #{service.cohort_ids.size}"
    puts
    puts "Invariant checks (all must be 0):"
    service.invariants.each { |k, v| puts "  #{k.to_s.ljust(32)} #{v}" }

    unless service.invariants_clean?
      abort "invariant violation — aborting"
    end
    puts "  ✓ all invariants pass"
    puts

    unless confirm
      puts "Dry-run complete. No run was created."
      puts "To create the run, rerun with CONFIRM=1:"
      puts "  bin/rails lurie:send_missed_cohort SOURCE_RUN_ID=#{source_id} CONFIRM=1"
      next
    end

    run = service.create_run!
    puts "✓ Created GenericEmailRun ##{run.id}"
    puts "  Enqueueing generation jobs..."

    EmailRunGenerationService.new(run).generate!
    run.reload

    puts
    puts "✓ Generation enqueued. #{run.total_count} emails to generate."
    puts "  Run status: #{run.status}"
    puts
    puts "REVIEW AND SEND IN ADMIN UI:"
    puts "  /admin/generic_email_runs/#{run.id}/review"
    puts
    puts "Nothing will leave Resend until you click 'Send' in the admin UI."
  end
end
