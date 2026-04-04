require "csv"

# Export SQL query results as a downloadable CSV file. ADMIN ONLY.
#
# Inherits all SQL validation and security from QueryDatabaseTool:
#   - pg_query AST parse (SELECT/WITH/EXPLAIN only)
#   - Column blocklist (strips password_digest, stripe_session_id)
#   - Audit logging ([ADMIN_SQL])
#
# Differences from QueryDatabaseTool:
#   - Returns CSV file (S3 presigned URL) instead of markdown table
#   - 10,000 row limit (vs 100)
#   - 30s query timeout (vs 10s)
#   - Presigned URL expires after 1 hour
#
module ChatTools
  class ExportCsvTool < QueryDatabaseTool
    MAX_ROWS = 10_000
    QUERY_TIMEOUT = "30s"
    S3_PREFIX = "chat-exports"
    PRESIGN_EXPIRY = 3600 # 1 hour

    def self.name
      "export_csv"
    end

    def self.description
      "Export SQL query results as a downloadable CSV file. ADMIN ONLY. " \
        "Same security as query_database (SELECT only, blocked columns stripped). " \
        "Max #{MAX_ROWS} rows. Returns a download link (expires in 1 hour). " \
        "Use when admin asks to export, download, or get a CSV/spreadsheet."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          sql: {
            type: "string",
            description: "A read-only SQL query (SELECT, WITH, or EXPLAIN only)"
          },
          filename: {
            type: "string",
            description: "Optional filename hint (e.g. 'launch_event_rsvps'). " \
              "Will be sanitized and timestamped automatically."
          }
        },
        required: ["sql"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      sql = (input["sql"] || input[:sql]).to_s.strip
      return "Please provide a SQL query." if sql.blank?

      filename_hint = sanitize_filename(input["filename"] || input[:filename] || "export")

      # Validate SQL (inherited — pg_query AST, SELECT only)
      validated_sql = validate_and_prepare_sql(sql)
      return validated_sql if validated_sql.is_a?(String) && validated_sql.start_with?("Error:")

      # Execute with timeout (inherited — uses self.class::QUERY_TIMEOUT)
      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      result = execute_with_timeout(validated_sql)
      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      if result.is_a?(String)
        log_query(sql, 0, elapsed_ms, error: true)
        return result
      end

      # Strip blocked columns (inherited)
      columns, rows = strip_blocked_columns(result)
      log_query(sql, rows.length, elapsed_ms)

      return "Query returned 0 rows. Nothing to export." if rows.empty?

      # NOTE: Entire CSV is built in-memory. Acceptable at 10K row cap (~few MB).
      # If MAX_ROWS increases significantly, switch to streaming via Tempfile.
      csv_string = CSV.generate do |csv|
        csv << columns
        rows.each { |row| csv << row }
      end

      # Upload to S3 and return presigned download URL
      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      s3_key = "#{S3_PREFIX}/#{user.id}/#{timestamp}_#{filename_hint}.csv"

      s3_client.put_object(
        bucket: bucket,
        key: s3_key,
        body: csv_string,
        content_type: "text/csv",
        content_disposition: "attachment; filename=\"#{filename_hint}.csv\""
      )

      presigned_url = Aws::S3::Presigner.new(client: s3_client)
        .presigned_url(:get_object, bucket: bucket, key: s3_key, expires_in: PRESIGN_EXPIRY)

      "Exported #{rows.length} row#{'s' if rows.length != 1} as CSV (#{elapsed_ms}ms).\n\n" \
        "**[Download CSV](#{presigned_url})**\n\n" \
        "_Link expires in 1 hour._"
    rescue => e
      Rails.logger.error("[ADMIN_CSV] user=#{user.id} error=#{e.class}: #{e.message}")
      Sentry.capture_exception(e, level: :warning, extra: { tool: "export_csv", user_id: user.id }) if defined?(Sentry)
      "Error exporting CSV: #{e.message}"
    end

    private

    def sanitize_filename(name)
      name.to_s.gsub(/[^a-zA-Z0-9_\-]/, "_").truncate(50, omission: "")
    end

    def s3_client
      @s3_client ||= Aws::S3::Client.new(
        region: Rails.application.credentials.dig(:aws, :region) || "us-west-2",
        access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
        secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
      )
    end

    def bucket
      Rails.application.credentials.dig(:aws, :bucket)
    end
  end
end
