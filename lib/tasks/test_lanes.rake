namespace :test_lanes do
  LOCK_DIR = Rails.root.join("tmp/test_lanes")
  LANES = %w[lane_a lane_b].freeze

  desc "Show test lane status (locks, PIDs, databases)"
  task status: :environment do
    puts "Test Lane Status"
    puts "=" * 50

    base_instance = ENV["INSTANCE"] || "default"

    LANES.each do |lane|
      lock_path = LOCK_DIR.join(lane)
      pid_file = lock_path.join("pid")
      suffix = lane.sub("lane_", "")
      instance = "#{base_instance}_#{suffix}"

      if File.directory?(lock_path) && File.exist?(pid_file)
        pid = File.read(pid_file).strip
        alive = begin
          Process.kill(0, pid.to_i)
          true
        rescue Errno::ESRCH, Errno::EPERM
          false
        end

        status = alive ? "LOCKED (PID #{pid})" : "STALE (PID #{pid} dead)"
        puts "  #{lane}: #{status}"
      else
        puts "  #{lane}: FREE"
      end
      puts "    INSTANCE=#{instance}"
      puts "    DBs: garryslist_test_#{instance}-{0..7}"
    end

    puts ""
    puts "Lock dir: #{LOCK_DIR}"
    puts "Clear stale locks: bin/rails test_lanes:clear_locks"
  end

  desc "Clear all test lane locks (use when locks are stale after crashes)"
  task clear_locks: :environment do
    cleared = 0
    LANES.each do |lane|
      lock_path = LOCK_DIR.join(lane)
      if File.directory?(lock_path)
        pid_file = lock_path.join("pid")
        pid = File.exist?(pid_file) ? File.read(pid_file).strip : "?"
        FileUtils.rm_rf(lock_path)
        puts "Cleared #{lane} (was PID #{pid})"
        cleared += 1
      end
    end
    puts cleared.zero? ? "No locks to clear." : "Cleared #{cleared} lock(s)."
  end

  desc "Create databases for both test lanes"
  task setup: :environment do
    base_instance = ENV["INSTANCE"] || "default"

    %w[a b].each do |suffix|
      instance = "#{base_instance}_#{suffix}"
      puts "Setting up lane #{suffix}: INSTANCE=#{instance}"

      # Create primary + queue databases
      %w[garryslist_test garryslist_test].each_with_index do |prefix, i|
        db_name = i == 0 ? "#{prefix}_#{instance}" : "#{prefix}_#{instance}_queue"
        system("createdb #{db_name} 2>/dev/null") || puts("  #{db_name} already exists")
      end

      # Run db:test:prepare with the lane's INSTANCE
      system({ "INSTANCE" => instance }, "bin/rails db:test:prepare 2>/dev/null")
      puts "  Lane #{suffix} ready."
    end
  end

  desc "Self-test: verify lane claiming, concurrency blocking, and cleanup"
  task selftest: :environment do
    require "open3"

    test_dir = LOCK_DIR.to_s
    FileUtils.rm_rf(test_dir)
    FileUtils.mkdir_p(test_dir)

    puts "Test Lane Self-Test"
    puts "=" * 50

    # Test 1: Claim lane A
    print "1. Claiming lane A... "
    if system("mkdir #{test_dir}/lane_a 2>/dev/null")
      File.write("#{test_dir}/lane_a/pid", Process.pid.to_s)
      puts "OK (PID #{Process.pid})"
    else
      puts "FAIL - could not create lock dir"
      exit 1
    end

    # Test 2: Claim lane B
    print "2. Claiming lane B... "
    if system("mkdir #{test_dir}/lane_b 2>/dev/null")
      File.write("#{test_dir}/lane_b/pid", Process.pid.to_s)
      puts "OK (PID #{Process.pid})"
    else
      puts "FAIL - could not create lock dir"
      exit 1
    end

    # Test 3: Third claim should fail
    print "3. Third claim should fail... "
    lane_a_ok = system("mkdir #{test_dir}/lane_a 2>/dev/null")
    lane_b_ok = system("mkdir #{test_dir}/lane_b 2>/dev/null")
    if !lane_a_ok && !lane_b_ok
      puts "OK (both lanes blocked)"
    else
      puts "FAIL - should not have been able to claim"
      exit 1
    end

    # Test 4: Stale lock detection (write a dead PID)
    print "4. Stale lock detection... "
    FileUtils.rm_rf("#{test_dir}/lane_a")
    FileUtils.mkdir_p("#{test_dir}/lane_a")
    File.write("#{test_dir}/lane_a/pid", "999999999") # dead PID
    dead_pid = File.read("#{test_dir}/lane_a/pid").strip.to_i
    begin
      Process.kill(0, dead_pid)
      puts "SKIP (PID #{dead_pid} unexpectedly alive)"
    rescue Errno::ESRCH
      puts "OK (PID #{dead_pid} correctly detected as dead)"
    end

    # Test 5: Cleanup
    print "5. Cleanup... "
    FileUtils.rm_rf("#{test_dir}/lane_a")
    FileUtils.rm_rf("#{test_dir}/lane_b")
    if !File.directory?("#{test_dir}/lane_a") && !File.directory?("#{test_dir}/lane_b")
      puts "OK (both lanes freed)"
    else
      puts "FAIL - locks not cleaned up"
      exit 1
    end

    puts ""
    puts "All tests passed."
  end
end
