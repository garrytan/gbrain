namespace :gov do
  desc "List offices with meeting ingestion sources configured"
  task offices: :environment do
    offices = Office.where("meeting_ingestion_sources != '{}'").includes(:jurisdiction)
    if offices.empty?
      puts "No offices with meeting ingestion sources. Run the migration to seed SF bodies."
      next
    end
    puts "Offices with meeting ingestion sources:"
    puts
    offices.each do |o|
      sources = o.meeting_ingestion_sources.keys.join(", ")
      puts "  #{o.slug.ljust(30)} | #{o.title.ljust(40)} | #{o.jurisdiction.name} | sources: #{sources}"
    end
  end

  desc "List recent meetings for an office"
  task :list, [:slug] => :environment do |_, args|
    abort "Usage: rake gov:list[sf-board-of-supervisors]" unless args[:slug]

    service = GranicusTranscriptService.new(args[:slug], verbose: true)
    meetings = service.list_meetings(limit: 10)

    puts "#{service.body_name} — #{meetings.length} recent meetings:"
    puts
    meetings.each do |m|
      puts "  clip_id: #{m[:clip_id].to_s.ljust(6)} | #{m[:date] || 'unknown date'} | #{m[:duration] || ''} | #{m[:title]}"
    end
  end

  desc "Ingest all documents (agenda + minutes + transcript) for the most recent meeting"
  task :ingest, [:slug] => :environment do |_, args|
    abort "Usage: rake gov:ingest[sf-board-of-supervisors]" unless args[:slug]

    office = Office.find_by!(slug: args[:slug])
    granicus = GranicusTranscriptService.new(office, verbose: true)
    meetings = granicus.list_meetings(limit: 1)
    abort "No meetings found" if meetings.empty?

    meeting_data = meetings.first
    meeting = find_or_create_meeting(office, meeting_data)

    # Discover agenda/minutes URLs if missing, then ingest all docs
    MeetingDocumentDiscoveryService.new(meeting, verbose: true).discover!
    MeetingDocumentIngestionService.new(meeting, verbose: true).ingest!
  end

  desc "Discover agenda/minutes URLs for a meeting via web search"
  task :discover, [:slug] => :environment do |_, args|
    abort "Usage: rake gov:discover[sf-board-of-supervisors]" unless args[:slug]

    office = Office.find_by!(slug: args[:slug])
    granicus = GranicusTranscriptService.new(office, verbose: true)
    meetings = granicus.list_meetings(limit: 1)
    abort "No meetings found" if meetings.empty?

    meeting = find_or_create_meeting(office, meetings.first)
    MeetingDocumentDiscoveryService.new(meeting, verbose: true).discover!

    meeting.reload
    puts
    puts "Meeting: #{meeting.title}"
    puts "  Agenda URL:  #{meeting.agenda_url || '(not found)'}"
    puts "  Minutes URL: #{meeting.minutes_url || '(not found)'}"
  end

  desc "Extract stories from the most recent meeting's transcript"
  task :extract, [:slug] => :environment do |_, args|
    abort "Usage: rake gov:extract[sf-board-of-supervisors]" unless args[:slug]

    office = Office.find_by!(slug: args[:slug])
    granicus = GranicusTranscriptService.new(office, verbose: true)
    meetings = granicus.list_meetings(limit: 1)
    abort "No meetings found" if meetings.empty?

    meeting_data = meetings.first
    meeting = find_or_create_meeting(office, meeting_data)

    # Fetch transcript if not already present
    if meeting.transcript_content_source.blank?
      result = granicus.fetch_transcript(meeting_data[:clip_id])
      source = ContentSource.create!(
        source_url: "transcript://#{office.slug}/#{meeting.external_id}",
        source_type: :article,
        title: "Transcript: #{meeting.title}",
        raw_content: result[:text],
        word_count: result[:word_count],
        crawl_status: :crawl_complete,
        last_fetched_at: Time.current
      )
      meeting.update!(transcript_content_source: source)
    end

    transcript = meeting.transcript_content_source.raw_content
    abort "No transcript content" if transcript.blank?

    # Summarize
    summarizer = TranscriptSummarizer.new(transcript, meeting_title: meeting.title, verbose: true)
    summary = summarizer.summarize!

    # Extract stories
    extractor = MeetingStoryExtractionService.new(text: summary, meeting_title: meeting.title, verbose: true)
    clusters = extractor.extract!

    # Print results
    print_clusters(clusters)

    scan = MeetingClusterPersistenceService.new(meeting).persist!(clusters)
    if scan
      puts "=" * 70
      puts "SAVED: #{clusters.length} clusters to Story Finder"
      puts "  Meeting: #{meeting.title} (Meeting ##{meeting.id})"
      puts "=" * 70
    end
  end

  desc "Extract stories from a specific meeting by clip_id"
  task :extract_meeting, [:slug, :clip_id] => :environment do |_, args|
    abort "Usage: rake gov:extract_meeting[sf-board-of-supervisors,52067]" unless args[:slug] && args[:clip_id]

    office = Office.find_by!(slug: args[:slug])
    granicus = GranicusTranscriptService.new(office, verbose: true)
    meeting_data = { clip_id: args[:clip_id], title: "#{office.title} — clip #{args[:clip_id]}" }
    meeting = find_or_create_meeting(office, meeting_data)

    result = granicus.fetch_transcript(args[:clip_id])
    source = meeting.transcript_content_source || ContentSource.create!(
      source_url: "transcript://#{office.slug}/#{meeting.external_id}",
      source_type: :article,
      title: "Transcript: #{meeting.title}",
      raw_content: result[:text],
      word_count: result[:word_count],
      crawl_status: :crawl_complete,
      last_fetched_at: Time.current
    )
    meeting.update!(transcript_content_source: source) unless meeting.transcript_content_source

    summarizer = TranscriptSummarizer.new(result[:text], meeting_title: meeting.title, verbose: true)
    summary = summarizer.summarize!

    extractor = MeetingStoryExtractionService.new(text: summary, meeting_title: meeting.title, verbose: true)
    clusters = extractor.extract!

    print_clusters(clusters)

    scan = MeetingClusterPersistenceService.new(meeting).persist!(clusters)
    if scan
      puts "=" * 70
      puts "SAVED: #{clusters.length} clusters to Story Finder"
      puts "  Meeting: #{meeting.title} (Meeting ##{meeting.id})"
      puts "=" * 70
    end
  end

  desc "Extract civic alerts from an upcoming meeting's agenda"
  task :alerts, [:slug] => :environment do |_, args|
    abort "Usage: rake gov:alerts[sf-board-of-supervisors]" unless args[:slug]

    office = Office.find_by!(slug: args[:slug])
    meeting = office.meetings.order(starts_at: :desc).first
    abort "No meetings found for #{office.title}" unless meeting

    # Ensure agenda is ingested
    if meeting.meeting_agenda_items.empty? && meeting.agenda_url.present?
      puts "Ingesting agenda first..."
      MeetingDocumentIngestionService.new(meeting, verbose: true).ingest!
    end

    if meeting.meeting_agenda_items.empty?
      abort "No agenda items found for #{meeting.title}. Ingest agenda first."
    end

    service = CivicAlertExtractionService.new(meeting, verbose: true)
    alerts = service.extract!

    puts
    puts "=" * 70
    puts "CIVIC ALERTS: #{alerts.length} items flagged"
    alerts.each do |alert|
      puts "  #{alert.score} — #{alert.headline}"
      puts "       #{alert.summary.to_s.truncate(120)}" if alert.summary.present?
    end
    puts "=" * 70
  end

  desc "Import last N meetings from Granicus for an office (creates Meeting records only)"
  task :import, [:slug, :count] => :environment do |_, args|
    abort "Usage: rake gov:import[sf-board-of-supervisors,5]" unless args[:slug]
    count = (args[:count] || 5).to_i

    office = Office.find_by!(slug: args[:slug])
    meetings = GranicusMeetingImportService.new(office).import!(limit: count)

    puts "Imported #{meetings.length} meetings for #{office.title}:"
    meetings.each do |m|
      status = m.previously_new_record? ? "CREATED" : "EXISTS"
      puts "  #{status}: #{m.title} (starts_at: #{m.starts_at&.strftime('%Y-%m-%d') || 'unknown'})"
    end
  end

  desc "Import last N meetings for ALL configured offices"
  task :import_all, [:count] => :environment do |_, args|
    count = (args[:count] || 5).to_i
    offices = Office.where("meeting_ingestion_sources != '{}'").includes(:jurisdiction)
    abort "No offices configured" if offices.empty?

    offices.find_each do |office|
      puts "\n#{'=' * 60}"
      puts "#{office.title} (#{office.slug})"
      puts '=' * 60
      meetings = GranicusMeetingImportService.new(office).import!(limit: count)
      meetings.each do |m|
        status = m.previously_new_record? ? "CREATED" : "EXISTS"
        puts "  #{status}: #{m.title} (starts_at: #{m.starts_at&.strftime('%Y-%m-%d') || 'unknown'})"
      end
    rescue => e
      puts "  ERROR: #{e.message}"
    end

    puts "\nTotal meetings in DB: #{Meeting.count}"
  end

  desc "Show meeting ingestion status for an office"
  task :status, [:slug] => :environment do |_, args|
    abort "Usage: rake gov:status[sf-board-of-supervisors]" unless args[:slug]

    office = Office.find_by!(slug: args[:slug])
    meetings = office.meetings.order(starts_at: :desc).limit(10)

    puts "#{office.title} — #{meetings.count} meetings:"
    puts
    meetings.each do |m|
      agenda = (m.content_source.present? || m.meeting_agenda_items.exists?) ? "✓" : "✗"
      minutes = m.minutes_content_source.present? ? "✓" : "✗"
      transcript = m.transcript_content_source.present? ? "✓" : "✗"
      items = m.meeting_agenda_items.count
      scans = m.news_scans.count
      alerts_count = m.civic_alerts.count
      puts "  #{m.title.ljust(50)} | A:#{agenda} M:#{minutes} T:#{transcript} | items:#{items} scans:#{scans} alerts:#{alerts_count}"
    end
  end

  desc "Backfill all offices: discover docs + ingest + extract stories for ALL adjourned meetings"
  task backfill_all: :environment do
    result = MeetingStoryPipeline.backfill_all do |office, meeting, extracted, error|
      if error
        puts "  #{meeting.title} — ERROR: #{error.message}"
      else
        meeting.reload
        agenda = meeting.agenda_url.present? ? "✓" : "✗"
        minutes_ok = meeting.minutes_content_source.present? ? "✓" : "✗"
        transcript = meeting.transcript_content_source.present? ? "✓" : "✗"
        stories = extracted ? meeting.news_scans.last&.cluster_count.to_i : 0
        puts "  #{meeting.title} — A:#{agenda} M:#{minutes_ok} T:#{transcript} stories:#{stories}"
      end
    end

    puts "\nDone. #{result[:meetings]} meetings processed, #{result[:stories]} stories extracted."
  end

  # ── Shared helpers (private-ish, used by multiple tasks) ──

  def find_or_create_meeting(office, meeting_data)
    GranicusMeetingImportService.new(office).find_or_create_meeting(meeting_data)
  end

  def print_clusters(clusters)
    clusters.each_with_index do |c, i|
      c = c.with_indifferent_access
      score = c[:worthiness_score].to_i
      dismissed = score < 40 ? " [DISMISSED]" : ""
      puts "  ┌─────────────────────────────────────────────────────────"
      puts "  │ ##{i + 1} — Score: #{score}#{dismissed}"
      puts "  │ Headline: #{c[:headline]}"
      puts "  │ Angle: #{c[:angle]}" if c[:angle].present?
      puts "  │ Why interesting: #{c[:why_interesting]}" if c[:why_interesting].present?
      if c[:editorial_brief].present?
        puts "  │"
        puts "  │ EDITORIAL BRIEF:"
        c[:editorial_brief].to_s.strip.each_line { |line| puts "  │   #{line.rstrip}" }
      end
      if c[:evidence_preview].present? && Array(c[:evidence_preview]).any?
        puts "  │"
        puts "  │ EVIDENCE:"
        Array(c[:evidence_preview]).each do |ev|
          ev = ev.with_indifferent_access
          puts "  │   • #{ev[:title]}"
          puts "  │     Quote: \"#{ev[:key_quote]}\"" if ev[:key_quote].present?
        end
      end
      puts "  └─────────────────────────────────────────────────────────"
      puts
    end
  end

  # persist_clusters extracted to MeetingClusterPersistenceService
end
