# Base class for discovery stages. Each stage follows:
#   configured? → execute → result
#
# Subclasses implement:
#   - execute — perform the actual discovery work
#   - configured? (optional) — return false to skip the stage
module DiscoveryStages
  class Base
    include VerboseLogging

    attr_reader :year, :states, :stats, :change_log, :errors

    def initialize(year:, states:, verbose: false)
      @year = year
      @states = states
      self.verbose_logging = verbose
      @stats = Hash.new(0)
      @change_log = []
      @errors = []
    end

    def discover!
      return skip_result unless configured?
      execute
      result
    rescue => e
      @errors << "#{stage_name}: #{e.message}"
      Rails.logger.error("[#{self.class.name}] #{e.class}: #{e.message}")
      error_result(e)
    end

    private

    def configured? = true

    def execute
      raise NotImplementedError, "#{self.class}#execute must be implemented"
    end

    def stage_name
      self.class.name.demodulize.underscore.sub(/_stage$/, "")
    end

    def result
      { stage: stage_name, stats: @stats.to_h, change_log: @change_log, errors: @errors }
    end

    def skip_result
      @stats[:status] = "skipped"
      result
    end

    def error_result(error)
      @stats[:status] = "error"
      @stats[:summary] = error.message
      result
    end

    # Shared helpers used by multiple stages

    def find_or_create_election_for_date(date_string, year)
      @election_cache ||= {}
      date = date_string.present? ? Date.parse(date_string) : nil
      cache_key = date || year

      @election_cache[cache_key] ||= begin
        if date
          election = Election.find_by(date: date)
          election || ElectionImportService.import_election(
            jurisdiction_code: "ca", year: date.year, month: date.month, day: date.day,
            name: "#{date.strftime('%B %-d, %Y')} Election"
          )
        else
          general = Date.new(year, 11, 3)
          election = Election.find_by(date: general) ||
                     Election.where("EXTRACT(YEAR FROM date) = ?", year).order(date: :asc).first
          election || ElectionImportService.import_election(
            jurisdiction_code: "ca", year: year, month: 11, day: 3,
            name: "#{year} General Election"
          )
        end
      end
    end

    def find_or_create_election_for_year(year)
      find_or_create_election_for_date(nil, year)
    end

    def record_discovery_source!(url:, source_type:, metadata:)
      source = DiscoverySource.find_or_initialize_by(url: url)
      source.source_type = source_type
      source.status = "active"
      source.metadata = (source.metadata || {}).merge(metadata)
      source.last_checked_at = Time.current
      source.save!
    end

    def extract_district_number(district_name)
      return nil if district_name.blank?
      match = district_name.match(/(\d+)/)
      match ? match[1].to_i : nil
    end

    def infer_jurisdiction_code(office_title, state)
      case office_title
      when /Governor|State Assembly|State Senate|Lieutenant|Attorney General|Secretary of State/i
        state.downcase
      when /U\.S\. Senate|U\.S\. House|Congress/i
        "us"
      when /Mayor|Board of Supervisors|Assessor|Public Defender|City Attorney/i
        "ca_sf"
      else
        state.downcase
      end
    end
  end
end
