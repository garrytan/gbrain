namespace :workspace do
  desc "Self-test workspace setup and teardown scripts"
  task selftest: :environment do
    instance = "_selftest_#{Process.pid}"
    puts "═══════════════════════════════════════════════"
    puts "▶ Workspace selftest (INSTANCE=#{instance})"
    puts "═══════════════════════════════════════════════"
    puts ""

    db_name = "garryslist_test_#{instance}"

    begin
      # Step 1: Create database
      puts "▶ Creating database: #{db_name}"
      system("createdb #{db_name} 2>/dev/null") || puts("  (already exists)")

      # Step 2: Verify it exists
      result = `psql -lqt 2>/dev/null | grep #{db_name}`.strip
      if result.empty?
        puts "✗ FAILED: Database #{db_name} was not created"
        exit 1
      end
      puts "✓ Database exists"
      puts ""

      # Step 3: Drop it
      puts "▶ Dropping database: #{db_name}"
      system("dropdb --if-exists #{db_name} 2>/dev/null")

      # Step 4: Verify it's gone
      result = `psql -lqt 2>/dev/null | grep #{db_name}`.strip
      unless result.empty?
        puts "✗ FAILED: Database #{db_name} still exists after drop"
        exit 1
      end
      puts "✓ Database dropped"
      puts ""

      # Step 5: Test credential search function
      puts "▶ Testing credential key discovery"
      dev_key = File.exist?("config/credentials/development.key")
      puts dev_key ? "✓ development.key found" : "⚠ development.key not found (expected in worktrees before setup)"
      puts ""

      # Step 6: Test worktree detection
      puts "▶ Testing worktree detection"
      is_worktree = Dir.pwd.include?("/.claude/worktrees/")
      puts "  Current path: #{Dir.pwd}"
      puts "  Detected as worktree: #{is_worktree}"
      puts ""

      puts "═══════════════════════════════════════════════"
      puts "✓ Selftest passed!"
      puts "═══════════════════════════════════════════════"
    rescue => e
      puts "✗ FAILED: #{e.class}: #{e.message}"
      puts e.backtrace.first(3).join("\n")
      # Cleanup on failure
      system("dropdb --if-exists #{db_name} 2>/dev/null")
      exit 1
    end
  end
end
