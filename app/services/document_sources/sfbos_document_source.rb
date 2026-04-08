# Scrapes sfbos.org meeting list pages for agenda and minutes PDF links.
#
# Used for Board of Supervisors + 4 BOS committees (Budget, Land Use, Rules, Govt Audit).
# Each committee has a meetings page at sfbos.org/meetings/<slug> with a table of meetings.
#
# HTML structure:
#   <table> with <tbody> rows, each containing:
#     - .views-field-field-date: <span class="date-display-single" content="2026-03-24T14:00:00-07:00">
#     - .views-field-field-meeting-type-1: <a href="/meeting/agenda/2026/bag032426_agenda">Agenda</a>
#     - .views-field-field-meeting-type-2: <a href="/meeting/minutes/2026/bag032426_minutes">Minutes</a>
#
module DocumentSources
  class SfbosDocumentSource
    include VerboseLogging

    def initialize(config, verbose: false)
      @meetings_url = config["meetings_url"]
      @verbose = verbose
      self.verbose_logging = verbose
    end

    def discover_agenda(meeting)
      row = find_meeting_row(meeting)
      return nil unless row

      link = row.at_css(".views-field-field-meeting-type-1 a")
      return nil unless link

      url = resolve_url(link["href"])
      log "[SfbosSource] Agenda found: #{url}"
      url
    end

    def discover_minutes(meeting)
      row = find_meeting_row(meeting)
      return nil unless row

      link = row.at_css(".views-field-field-meeting-type-2 a")
      return nil unless link

      url = resolve_url(link["href"])
      log "[SfbosSource] Minutes found: #{url}"
      url
    end

    private

    def find_meeting_row(meeting)
      doc = fetch_page
      return nil unless doc

      target_date = meeting.starts_at&.to_date
      return nil unless target_date

      doc.css("tbody tr").find do |row|
        date_span = row.at_css(".views-field-field-date .date-display-single")
        next unless date_span

        content = date_span["content"]
        next unless content

        row_date = Date.parse(content) rescue nil
        row_date == target_date
      end
    end

    def fetch_page
      return @page if defined?(@page)
      @page = begin
        log "[SfbosSource] Fetching #{@meetings_url}"
        response = Faraday.new { |f| f.options.timeout = 15 }.get(@meetings_url)
        unless response.success?
          log "[SfbosSource] HTTP #{response.status} from #{@meetings_url}"
          return nil
        end
        Nokogiri::HTML(response.body)
      rescue Faraday::Error => e
        log "[SfbosSource] Fetch failed: #{e.message}"
        nil
      end
    end

    def resolve_url(path)
      return path if path.start_with?("http")
      "https://sfbos.org#{path}"
    end
  end
end
