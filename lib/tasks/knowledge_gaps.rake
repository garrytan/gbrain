namespace :knowledge_gaps do
  desc "Detect knowledge gaps and send admin email"
  task report: :environment do
    period_end = Time.current
    period_start = 30.days.ago

    puts "Detecting knowledge gaps (#{period_start.strftime('%b %d')} - #{period_end.strftime('%b %d')})..."
    gaps = KnowledgeGapService.new(since: period_start).detect

    if gaps.empty?
      puts "No knowledge gaps found (fewer than 3 unlinked memories in relevant categories)."
    else
      puts "Found #{gaps.size} knowledge gaps. Sending admin email..."
      AdminMailer.weekly_knowledge_gaps(gaps, period_start: period_start, period_end: period_end).deliver_now
      puts "Email sent."
    end
  end

  desc "Preview knowledge gaps (no email)"
  task preview: :environment do
    period_start = 30.days.ago

    puts "Detecting knowledge gaps (last 30 days)..."
    gaps = KnowledgeGapService.new(since: period_start).detect

    if gaps.empty?
      puts "No knowledge gaps found."
    else
      puts "#{gaps.size} knowledge gaps:\n\n"
      gaps.each_with_index do |gap, i|
        puts "#{i + 1}. #{gap[:entity_name]} (#{gap[:entity_type]})"
        puts "   Mentions: #{gap[:mention_count]} | Users: #{gap[:user_count]}"
        gap[:sample_contexts]&.each { |ctx| puts "   - #{ctx}" }
        puts ""
      end
    end
  end
end
