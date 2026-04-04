# Read-only SQL query tool for admin users. ADMIN ONLY.
#
# ─── Security Layers ───────────────────────────────────────────
#
#   ┌──────────────────────────────────────────────────────┐
#   │  User input (natural language)                       │
#   └──────────┬───────────────────────────────────────────┘
#              ▼
#   ┌──────────────────────────────────────────────────────┐
#   │  Layer 6: Admin gate (user.admin? && !user.blocked?) │
#   └──────────┬───────────────────────────────────────────┘
#              ▼
#   ┌──────────────────────────────────────────────────────┐
#   │  Layer 1: pg_query AST parse                         │
#   │  Only SELECT / WITH / EXPLAIN allowed                │
#   │  Rejects: INSERT, UPDATE, DELETE, DROP, ALTER, multi │
#   └──────────┬───────────────────────────────────────────┘
#              ▼
#   ┌──────────────────────────────────────────────────────┐
#   │  Layer 5: Row limit — inject/cap LIMIT 100           │
#   └──────────┬───────────────────────────────────────────┘
#              ▼
#   ┌──────────────────────────────────────────────────────┐
#   │  Transaction { SET LOCAL statement_timeout = '10s' } │
#   │  → Execute query                                     │
#   └──────────┬───────────────────────────────────────────┘
#              ▼
#   ┌──────────────────────────────────────────────────────┐
#   │  Layer 2: Column blocklist                           │
#   │  Strip password_digest, stripe_session_id from output│
#   └──────────┬───────────────────────────────────────────┘
#              ▼
#   ┌──────────────────────────────────────────────────────┐
#   │  Layer 4: Audit log                                  │
#   │  [ADMIN_SQL] user=N query=... rows=N ms=N            │
#   └──────────┬───────────────────────────────────────────┘
#              ▼
#   ┌──────────────────────────────────────────────────────┐
#   │  Format as markdown table → return to LLM            │
#   └──────────────────────────────────────────────────────┘
#
#   Layer 3 (prompt-level): System prompt instructs LLM to
#   NEVER pass PII into web_search or other external tools.
#
module ChatTools
  class QueryDatabaseTool < BaseTool
    MAX_ROWS = 100
    QUERY_TIMEOUT = "10s"
    BLOCKED_COLUMNS = %w[password_digest stripe_session_id].freeze

    # Allowed top-level statement types from pg_query AST (hash keys on stmt node)
    ALLOWED_STMT_KEYS = %i[select_stmt explain_stmt].freeze

    def self.name
      "query_database"
    end

    def self.description
      "Execute a read-only SQL query against the application database. ADMIN ONLY. " \
        "Returns results as a markdown table. Only SELECT, WITH, and EXPLAIN are allowed. " \
        "Max #{MAX_ROWS} rows. Use read_model_schema to discover table structure first."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          sql: {
            type: "string",
            description: "A read-only SQL query (SELECT, WITH, or EXPLAIN only)"
          }
        },
        required: ["sql"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      sql = (input["sql"] || input[:sql]).to_s.strip
      return "Please provide a SQL query." if sql.blank?

      # Layer 1: Validate SQL via pg_query AST
      validated_sql = validate_and_prepare_sql(sql)
      return validated_sql if validated_sql.is_a?(String) && validated_sql.start_with?("Error:")

      # Execute with timeout inside transaction
      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      result = execute_with_timeout(validated_sql)
      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      if result.is_a?(String)
        # Error message from execution
        log_query(sql, 0, elapsed_ms, error: true)
        return result
      end

      # Layer 2: Strip blocked columns
      columns, rows = strip_blocked_columns(result)

      # Layer 4: Audit log
      log_query(sql, rows.length, elapsed_ms)

      format_as_markdown_table(columns, rows, elapsed_ms)
    rescue => e
      Rails.logger.error("[ADMIN_SQL] user=#{user.id} error=#{e.class}: #{e.message}")
      Sentry.capture_exception(e, level: :warning, extra: { tool: "query_database", user_id: user.id }) if defined?(Sentry)
      "Error executing query: #{e.message}"
    end

    private

    def validate_and_prepare_sql(sql)
      if pg_query_available?
        validate_with_pg_query(sql)
      else
        validate_with_prepare(sql)
      end
    end

    def validate_with_pg_query(sql)
      parsed = PgQuery.parse(sql)
      stmts = parsed.tree.stmts

      # Reject multiple statements
      if stmts.length > 1
        return "Error: Only single statements are allowed. Remove the semicolon and extra statements."
      end

      stmt = stmts.first&.stmt
      return "Error: Could not parse SQL statement." unless stmt

      # Check statement type via hash keys (pg_query uses :select_stmt, :insert_stmt, etc.)
      stmt_key = stmt.to_h.keys.find { |k| stmt.send(k).is_a?(Google::Protobuf::MessageExts) rescue false }
      stmt_key ||= stmt.to_h.keys.first
      unless ALLOWED_STMT_KEYS.include?(stmt_key)
        type_name = stmt_key.to_s.sub("_stmt", "").upcase
        return "Error: Only SELECT, WITH, and EXPLAIN queries are allowed. Got: #{type_name}"
      end

      # Layer 5: Inject or cap LIMIT
      inject_limit(parsed, stmt, stmt_key)
    rescue PgQuery::ParseError => e
      "Error: SQL parse error — #{e.message}"
    end

    def inject_limit(parsed, stmt, stmt_key)
      deparsed = parsed.deparse

      # Find the select_stmt node (may be nested under explain_stmt)
      select_stmt = if stmt_key == :explain_stmt
        stmt.explain_stmt&.query&.select_stmt
      else
        stmt.select_stmt
      end

      if select_stmt
        limit_count = select_stmt.limit_count
        if limit_count
          existing_limit = limit_count.a_const&.ival&.ival
          if existing_limit && existing_limit > self.class::MAX_ROWS
            return deparsed.sub(/LIMIT\s+\d+/i, "LIMIT #{self.class::MAX_ROWS}")
          end
          return deparsed
        end
      end

      # No LIMIT found on a SELECT — inject one (skip for EXPLAIN)
      if stmt_key == :select_stmt
        "#{deparsed} LIMIT #{self.class::MAX_ROWS}"
      else
        deparsed
      end
    end

    def validate_with_prepare(sql)
      # Fallback: use PREPARE to let PostgreSQL validate the SQL without executing it
      normalized = sql.strip.gsub(/;\s*\z/, "")

      # Basic check: reject obvious write operations
      first_keyword = normalized.split(/\s+/).first&.upcase
      unless %w[SELECT WITH EXPLAIN].include?(first_keyword)
        return "Error: Only SELECT, WITH, and EXPLAIN queries are allowed."
      end

      # Block DML keywords anywhere in the query (CTE smuggling: WITH x AS (DELETE ...) SELECT ...)
      dml_pattern = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|CREATE)\b/i
      if normalized.match?(dml_pattern)
        return "Error: Data-modifying statements are not allowed, including inside CTEs."
      end

      # Use PREPARE to validate syntax without executing
      prepare_name = "admin_sql_check_#{SecureRandom.hex(4)}"
      ActiveRecord::Base.connection.execute("PREPARE #{prepare_name} AS #{normalized}")
      ActiveRecord::Base.connection.execute("DEALLOCATE #{prepare_name}")

      # Inject LIMIT if not present
      if first_keyword == "SELECT" && normalized !~ /\bLIMIT\s+\d+/i
        "#{normalized} LIMIT #{self.class::MAX_ROWS}"
      elsif (match = normalized.match(/\bLIMIT\s+(\d+)/i)) && match[1].to_i > self.class::MAX_ROWS
        normalized.sub(/LIMIT\s+\d+/i, "LIMIT #{self.class::MAX_ROWS}")
      else
        normalized
      end
    rescue ActiveRecord::StatementInvalid => e
      "Error: #{e.message.split("\n").first}"
    end

    def execute_with_timeout(sql)
      ActiveRecord::Base.transaction do
        ActiveRecord::Base.connection.execute("SET LOCAL statement_timeout = '#{self.class::QUERY_TIMEOUT}'")
        ActiveRecord::Base.connection.exec_query(sql)
      end
    rescue ActiveRecord::QueryCanceled, ActiveRecord::StatementInvalid => e
      if e.message.include?("cancel") || e.message.include?("timeout")
        "Error: Query timed out after #{self.class::QUERY_TIMEOUT}. Try a simpler query or add more specific WHERE conditions."
      else
        "Error: #{e.message.split("\n").first}"
      end
    end

    def strip_blocked_columns(result)
      columns = result.columns.reject { |c| self.class::BLOCKED_COLUMNS.include?(c) }
      rows = result.rows.map do |row|
        result.columns.each_with_index.filter_map do |col, i|
          row[i] unless self.class::BLOCKED_COLUMNS.include?(col)
        end
      end
      [columns, rows]
    end

    def format_as_markdown_table(columns, rows, elapsed_ms)
      return "Query returned 0 rows. (#{elapsed_ms}ms)" if rows.empty?

      output = String.new
      output << "| #{columns.join(' | ')} |\n"
      output << "| #{columns.map { '---' }.join(' | ')} |\n"
      rows.each do |row|
        formatted = row.map { |v| v.nil? ? "NULL" : v.to_s.truncate(200) }
        output << "| #{formatted.join(' | ')} |\n"
      end
      output << "\n_#{rows.length} row#{'s' if rows.length != 1} returned (#{elapsed_ms}ms)_"
      output
    end

    def log_query(sql, row_count, elapsed_ms, error: false)
      status = error ? "ERROR" : "OK"
      Rails.logger.info("[ADMIN_SQL] user=#{user.id} status=#{status} rows=#{row_count} ms=#{elapsed_ms} query=#{sql.truncate(500)}")
    end

    def pg_query_available?
      return @pg_query_available if defined?(@pg_query_available)
      @pg_query_available = begin
        require "pg_query"
        true
      rescue LoadError
        false
      end
    end
  end
end
