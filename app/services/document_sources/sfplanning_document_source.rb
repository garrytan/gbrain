# Scrapes sfplanning.org hearing archives for agenda and minutes PDF links.
#
# Used for Planning Commission only.
# Archive page at sfplanning.org/cpc-hearing-archives has a table of hearings.
#
# HTML structure:
#   <table> with rows, each containing:
#     - <td> with date text: "March 26, 2026"
#     - <td> with <a href="...pdf">Agenda</a> or plain "Agenda" (no link)
#     - <td> with <a href="...pdf">Minutes</a> or "N/A"
#
# Agenda PDFs: sfplanning.org/sites/default/files/agendas/YYYY-MM/<filename>.pdf
# Minutes PDFs: commissions.sfplanning.org/cpcpackets/<filename>.min.pdf
#
module DocumentSources
  class SfplanningDocumentSource
    include VerboseLogging

    ARCHIVE_URL = "https://sfplanning.org/cpc-hearing-archives".freeze

    def initialize(config, verbose: false)
      @meetings_url = config["meetings_url"] || ARCHIVE_URL
      @verbose = verbose
      self.verbose_logging = verbose
    end

    def discover_agenda(meeting)
      row = find_meeting_row(meeting)
      return nil unless row

      cells = row.css("td")
      agenda_cell = cells[1] # second column is Agenda
      return nil unless agenda_cell

      link = agenda_cell.at_css("a[href*='.pdf']")
      return nil unless link

      url = link["href"]
      url = "https://sfplanning.org#{url}" unless url.start_with?("http")
      log "[SfplanningSource] Agenda found: #{url}"
      url
    end

    def discover_minutes(meeting)
      row = find_meeting_row(meeting)
      return nil unless row

      cells = row.css("td")
      minutes_cell = cells[2] # third column is Minutes
      return nil unless minutes_cell

      link = minutes_cell.at_css("a[href*='.pdf']")
      return nil unless link

      url = link["href"]
      url = "https://sfplanning.org#{url}" unless url.start_with?("http")
      log "[SfplanningSource] Minutes found: #{url}"
      url
    end

    private

    def find_meeting_row(meeting)
      doc = fetch_page
      return nil unless doc

      target_date = meeting.starts_at&.to_date
      return nil unless target_date

      # Format target date to match sfplanning's format: "March 26, 2026"
      target_str = target_date.strftime("%B %-d, %Y")

      doc.css("table tbody tr, table tr").find do |row|
        first_cell = row.at_css("td")
        next unless first_cell

        cell_text = first_cell.text.strip
        # Match the date portion (ignore "(Cancelled)" and other suffixes)
        cell_text.start_with?(target_str)
      end
    end

    def fetch_page
      return @page if defined?(@page)
      @page = begin
        log "[SfplanningSource] Fetching #{@meetings_url}"
        response = Faraday.new { |f| f.options.timeout = 15 }.get(@meetings_url)
        unless response.success?
          log "[SfplanningSource] HTTP #{response.status}"
          return nil
        end
        Nokogiri::HTML(response.body)
      rescue Faraday::Error => e
        log "[SfplanningSource] Fetch failed: #{e.message}"
        nil
      end
    end
  end
end
