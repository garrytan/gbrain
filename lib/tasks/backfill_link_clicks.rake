namespace :email do
  desc "Backfill LinkClick records into EmailEvent (dry_run by default, DRY_RUN=0 to execute, FORCE=1 to re-run)"
  task backfill_clicks: :environment do
    dry_run = ENV["DRY_RUN"] != "0"
    force = ENV["FORCE"] == "1"
    LinkClickBackfillService.run(dry_run: dry_run, force: force)
  end
end
