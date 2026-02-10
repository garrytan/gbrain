# Lightweight query counter for N+1 detection tests
# Usage:
#   queries = QueryCounter.count { some_code_here }
#   assert queries[:content_sources] <= 2, "N+1 on ContentSource"
#
#   QueryCounter.count_by_table { ... }  # returns { "content_sources" => 3, "posts" => 1, ... }
module QueryCounter
  # Count all SQL queries (excluding SCHEMA/EXPLAIN), returns integer
  def self.count(&block)
    counter = 0
    callback = ->(_name, _start, _finish, _id, payload) {
      sql = payload[:sql]
      next if sql.match?(/\A\s*(SCHEMA|EXPLAIN|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/i)
      counter += 1
    }
    ActiveSupport::Notifications.subscribed(callback, "sql.active_record", &block)
    counter
  end

  # Count queries grouped by table name, returns Hash { "table_name" => count }
  def self.count_by_table(&block)
    counts = Hash.new(0)
    callback = ->(_name, _start, _finish, _id, payload) {
      sql = payload[:sql]
      next if sql.match?(/\A\s*(SCHEMA|EXPLAIN|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/i)

      # Extract table name from SELECT ... FROM "table_name" or FROM table_name
      table = sql[/FROM\s+"?(\w+)"?/i, 1]
      counts[table] += 1 if table
    }
    ActiveSupport::Notifications.subscribed(callback, "sql.active_record", &block)
    counts
  end

  # Count queries matching a pattern, returns integer
  def self.count_matching(pattern, &block)
    counter = 0
    callback = ->(_name, _start, _finish, _id, payload) {
      counter += 1 if payload[:sql].match?(pattern)
    }
    ActiveSupport::Notifications.subscribed(callback, "sql.active_record", &block)
    counter
  end
end
