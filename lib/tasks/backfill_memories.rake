namespace :backfill do
  desc "Re-extract memories for outreach replies that may have missed behavioral signals"
  task hostile_reply_memories: :environment do
    BackfillHostileReplyMemoriesService.run
  end

  desc "Preview which replies would be re-extracted (no changes)"
  task hostile_reply_memories_dry_run: :environment do
    BackfillHostileReplyMemoriesService.run(dry_run: true)
  end
end
