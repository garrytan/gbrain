# frozen_string_literal: true

namespace :contexts do
  desc "Reclassify published posts missing article_type. Usage: bin/rails 'contexts:reclassify[dry_run]' or 'contexts:reclassify[apply]'"
  task :reclassify, [:mode] => :environment do |_t, args|
    mode = args[:mode] || "dry_run"
    unless %w[dry_run apply].include?(mode)
      puts "Usage: bin/rails 'contexts:reclassify[dry_run|apply]'"
      exit 1
    end

    posts = Post.where(status: :published).where.not(outline: nil).order(:id)
    candidates = posts.select { |p| p.outline.is_a?(Hash) && p.outline["article_type"].blank? }

    puts "Found #{candidates.size} published posts with no article_type (mode: #{mode})"
    puts ""

    if mode == "dry_run"
      puts format("%-6s %-60s %s", "ID", "TITLE", "STATUS")
      puts "-" * 80
      candidates.each do |post|
        puts format("%-6d %-60s %s", post.id, post.title.to_s.truncate(58), "would classify")
      end
      puts ""
      puts "Run with 'apply' to enqueue ClassifyPostJob for each: bin/rails 'contexts:reclassify[apply]'"
    else
      enqueued = 0
      candidates.each do |post|
        BulkJob.perform_later("ClassifyPostJob", post.id)
        enqueued += 1
      end
      puts "Enqueued #{enqueued} ClassifyPostJob jobs via BulkJob (concurrency: #{ENV.fetch('BULK_CONCURRENCY', 2)})."
      puts "Monitor progress in admin/solid_queue or check Rails logs for [ClassifyPostJob] entries."
    end
  end
end
